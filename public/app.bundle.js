const {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback
} = React;

// ----------------------------------------------------
// FETCH INTERCEPTOR (MULTI-TENANT & TERMINAL ID)
// ----------------------------------------------------
let terminalId = localStorage.getItem("auraflow_terminal_id");
if (!terminalId) {
  terminalId = "term_" + Math.random().toString(36).substring(2, 10);
  localStorage.setItem("auraflow_terminal_id", terminalId);
}
const originalFetch = window.fetch;
window.fetch = async function (url, options = {}) {
  const token = localStorage.getItem("auraflow_pos_token");
  options = options || {};
  const headers = {
    ...options.headers,
    "x-terminal-id": terminalId
  };
  if (token && typeof url === "string" && url.startsWith("/api/")) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  options.headers = headers;
  const response = await originalFetch(url, options);
  if (response.status === 401 && typeof url === "string" && !url.startsWith("/api/auth/login") && !url.startsWith("/api/auth/register") && !url.startsWith("/api/auth/demo")) {
    localStorage.removeItem("auraflow_pos_token");
    if (window.__posHandleLogout) {
      window.__posHandleLogout();
    }
  }
  return response;
};

// ============================================================================
// OMNICHANNEL SUPERMARKET SCANNER ENGINE (Walmart-Grade QR & 1D/2D Barcodes)
// ============================================================================
function parseScannedCode(rawText) {
  if (!rawText) return null;
  let code = String(rawText).trim();

  // 1. URL / GS1 Digital Link URI
  if (code.startsWith("http://") || code.startsWith("https://")) {
    try {
      const url = new URL(code);
      // Query parameters
      const q = url.searchParams.get("code") || url.searchParams.get("barcode") || url.searchParams.get("sku") || url.searchParams.get("gtin") || url.searchParams.get("id");
      if (q) return {
        code: q.trim(),
        type: "url_param"
      };

      // GS1 Digital Link path: /01/{gtin}
      const gs1Match = url.pathname.match(/\/01\/([0-9]{8,14})/);
      if (gs1Match) return {
        code: gs1Match[1],
        type: "gs1_digital_link"
      };

      // Last path segment
      const segs = url.pathname.split("/").filter(Boolean);
      if (segs.length > 0) {
        const last = decodeURIComponent(segs[segs.length - 1]);
        if (last && last.length >= 2) return {
          code: last.trim(),
          type: "url_path"
        };
      }
    } catch (e) {}
  }

  // 2. JSON encoded QR: e.g. {"barcode":"74410010099"} or {"code":"..."}
  if (code.startsWith("{") && code.endsWith("}")) {
    try {
      const obj = JSON.parse(code);
      const val = obj.barcode || obj.code || obj.sku || obj.id || obj.gtin;
      if (val) return {
        code: String(val).trim(),
        type: "json"
      };
    } catch (e) {}
  }

  // 3. Key-Value formatted QR: CODE:74410010099 or SKU=ARR01
  const kvMatch = code.match(/^(?:CODE|BARCODE|SKU|GTIN|ID)[:=]([^\s;]+)/i);
  if (kvMatch) return {
    code: kvMatch[1].trim(),
    type: "key_value"
  };

  // 4. GS1 with AI prefix: (01)07441001009912 or 0107441001009912
  const aiMatch = code.match(/^\(?01\)?([0-9]{8,14})/);
  if (aiMatch) return {
    code: aiMatch[1],
    type: "gs1_ai"
  };

  // 5. Raw string (standard barcode or direct text)
  return {
    code,
    type: "raw"
  };
}
function findProductByScannedCode(rawText, productsList) {
  if (!rawText || !productsList || productsList.length === 0) return null;
  const parsed = parseScannedCode(rawText);
  if (!parsed || !parsed.code) return null;
  const target = parsed.code.toLowerCase().trim();
  const targetClean = target.replace(/[^a-z0-9]/gi, "");

  // Strategy 1: Exact match on barcode or SKU
  let found = productsList.find(p => p.barcode && p.barcode.toLowerCase() === target || p.sku && p.sku.toLowerCase() === target);
  if (found) return {
    product: found,
    quantity: 1,
    method: "exact"
  };

  // Strategy 2: Variable weight scale barcode (Carnicería/Supermercado)
  // Format: 20XXXXXWWWWWC (20 + 5 product digits + 5 weight/price digits + check digit)
  if (/^2[0-9]{11,12}$/.test(targetClean)) {
    const itemPrefix = targetClean.substring(0, 7);
    const subCode = targetClean.substring(2, 7);
    const valuePart = targetClean.substring(7, 12);
    found = productsList.find(p => {
      const b = (p.barcode || "").replace(/[^0-9]/g, "");
      return b === itemPrefix || b === subCode || b === "20" + subCode;
    });
    if (found) {
      let weight = parseFloat(valuePart) / 1000;
      if (weight <= 0) weight = 1;
      return {
        product: found,
        quantity: weight,
        method: "scale_weight",
        isWeight: true
      };
    }
  }

  // Strategy 3: Leading zero / GTIN normalization (GTIN-14 vs EAN-13 vs UPC-A)
  const cleanNoLeading = targetClean.replace(/^0+/, "");
  found = productsList.find(p => {
    const b = (p.barcode || "").toLowerCase().replace(/[^a-z0-9]/gi, "").replace(/^0+/, "");
    const s = (p.sku || "").toLowerCase().replace(/[^a-z0-9]/gi, "").replace(/^0+/, "");
    return b && (b === cleanNoLeading || cleanNoLeading.startsWith(b)) || s && (s === cleanNoLeading || cleanNoLeading.startsWith(s));
  });
  if (found) return {
    product: found,
    quantity: 1,
    method: "gtin_normalized"
  };

  // Strategy 4: Numeric ID match if applicable
  if (/^\d+$/.test(target)) {
    const idNum = parseInt(target, 10);
    found = productsList.find(p => p.id === idNum);
    if (found) return {
      product: found,
      quantity: 1,
      method: "id"
    };
  }

  // Strategy 5: Exact product name match (case-insensitive)
  found = productsList.find(p => p.name && p.name.toLowerCase() === target);
  if (found) return {
    product: found,
    quantity: 1,
    method: "name"
  };
  return null;
}

// Simple Web Audio Sound Effects (Zero external file dependencies)
const playSound = (type = "beep") => {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    if (type === "beep" || type === "supermarket") {
      // Walmart/Datalogic Magellan 2450Hz crisp checkout beep
      osc.type = "sine";
      osc.frequency.setValueAtTime(2450, ctx.currentTime);
      gain.gain.setValueAtTime(0.25, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.065);
      osc.start();
      osc.stop(ctx.currentTime + 0.065);
    } else if (type === "success") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } else if (type === "error") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(220, ctx.currentTime);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
      osc.start();
      osc.stop(ctx.currentTime + 0.2);
    }
  } catch (e) {}
};

// ----------------------------------------------------
// ERROR BOUNDARY (FASE 0.2)
// ----------------------------------------------------
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      error: null
    };
  }
  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      error
    };
  }
  componentDidCatch(error, errorInfo) {
    console.error("ErrorBoundary caught an error:", error, errorInfo);
  }
  render() {
    if (this.state.hasError) {
      return /*#__PURE__*/React.createElement("div", {
        className: "min-h-screen bg-slate-950 text-white flex flex-col items-center justify-center p-6 text-center"
      }, /*#__PURE__*/React.createElement("div", {
        className: "w-16 h-16 rounded-2xl bg-rose-500/20 text-rose-400 flex items-center justify-center text-3xl mb-4 border border-rose-500/30"
      }, "\u26A0\uFE0F"), /*#__PURE__*/React.createElement("h1", {
        className: "text-xl font-bold mb-2"
      }, "Se produjo un error inesperado"), /*#__PURE__*/React.createElement("p", {
        className: "text-xs text-slate-400 max-w-md mb-6"
      }, this.state.error?.message || "Ocurrió un fallo en la interfaz del punto de venta."), /*#__PURE__*/React.createElement("button", {
        onClick: () => window.location.reload(),
        className: "px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 font-bold rounded-xl text-sm shadow-lg transition"
      }, "Reiniciar POS"));
    }
    return this.props.children;
  }
}

// ----------------------------------------------------
// TOAST NOTIFICATION CONTAINER
// ----------------------------------------------------
function ToastContainer({
  toasts,
  removeToast
}) {
  if (toasts.length === 0) return null;
  return /*#__PURE__*/React.createElement("div", {
    className: "fixed top-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none"
  }, toasts.map(t => /*#__PURE__*/React.createElement("div", {
    key: t.id,
    className: `pointer-events-auto p-3.5 rounded-xl border shadow-2xl text-xs flex items-center justify-between gap-2 backdrop-blur-md transition transform duration-200 ${t.type === 'error' ? 'bg-rose-950/90 border-rose-500/50 text-rose-200' : t.type === 'success' ? 'bg-emerald-950/90 border-emerald-500/50 text-emerald-200' : 'bg-slate-900/90 border-slate-700 text-slate-200'}`
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, t.type === 'error' ? '❌' : t.type === 'success' ? '✅' : 'ℹ️'), /*#__PURE__*/React.createElement("span", null, t.message)), /*#__PURE__*/React.createElement("button", {
    onClick: () => removeToast(t.id),
    className: "text-slate-400 hover:text-white font-bold p-1"
  }, "\u2715"))));
}

// ----------------------------------------------------
// MAIN APPLICATION COMPONENT
// ----------------------------------------------------
function App() {
  const [activeTab, setActiveTab] = useState("pos"); // pos, tables, kds, products, sales, settings
  const [config, setConfig] = useState(null);
  const [configError, setConfigError] = useState(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [user, setUser] = useState(null);
  const [users, setUsers] = useState([]);
  const [tenant, setTenant] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(() => Boolean(localStorage.getItem("auraflow_pos_token")));
  const [authChecking, setAuthChecking] = useState(true);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authMode, setAuthMode] = useState("login"); // login | register
  const [shift, setShift] = useState(null);
  const [haciendaOnline, setHaciendaOnline] = useState(false);

  // Notifications (Toasts)
  const [toasts, setToasts] = useState([]);
  const addToast = useCallback((message, type = "info") => {
    const id = Date.now() + Math.random();
    setToasts(prev => [...prev, {
      id,
      message,
      type
    }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 3500);
  }, []);
  const removeToast = id => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // Catalog State
  const [categories, setCategories] = useState([]);
  const [products, setProducts] = useState([]);
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");

  // Cart / Order State
  const [currentOrder, setCurrentOrder] = useState(null);
  const [cartItems, setCartItems] = useState([]);
  const [selectedTable, setSelectedTable] = useState(null);
  const [tables, setTables] = useState([]);

  // Mobile Views
  const [mobileCartDrawerOpen, setMobileCartDrawerOpen] = useState(false);
  const [showMobileMore, setShowMobileMore] = useState(false);

  // Modals & Panels
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [showShiftModal, setShowShiftModal] = useState(false);
  const [showAiDrawer, setShowAiDrawer] = useState(false);
  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [receiptHtmlContent, setReceiptHtmlContent] = useState("");
  const [receiptBlobUrl, setReceiptBlobUrl] = useState("");
  const [selectedPinUsername, setSelectedPinUsername] = useState("admin");
  const [showProductModal, setShowProductModal] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [weightModalProduct, setWeightModalProduct] = useState(null);
  const [weightInput, setWeightInput] = useState("1.00");
  const [showScannerModal, setShowScannerModal] = useState(false);
  const [scanFlash, setScanFlash] = useState(false);
  const [lastScannedItem, setLastScannedItem] = useState(null);
  const lastScannedTimeRef = useRef(0);
  const lastScannedCodeRef = useRef("");
  const html5QrCodeRef = useRef(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrModalUrl, setQrModalUrl] = useState("");
  const [kdsOrders, setKdsOrders] = useState([]);
  const videoRef = useRef(null);
  const scannerStreamRef = useRef(null);

  // Custom Replacement Modals State (FASE 4.4)
  const [discountModalOpen, setDiscountModalOpen] = useState(false);
  const [discountInput, setDiscountInput] = useState("10");
  const [customerModalOpen, setCustomerModalOpen] = useState(false);
  const [customerForm, setCustomerForm] = useState({
    name: "",
    id_number: "",
    id_type: "01",
    email: ""
  });
  const [priceModal, setPriceModal] = useState({
    open: false,
    product: null,
    value: ""
  });
  const [stockModal, setStockModal] = useState({
    open: false,
    product: null,
    value: ""
  });
  const [confirmModal, setConfirmModal] = useState({
    open: false,
    title: "",
    message: "",
    onConfirm: null
  });
  const [voidSaleModal, setVoidSaleModal] = useState({
    open: false,
    sale: null,
    reason: ""
  });

  // Checkout form state
  const [checkoutDocType, setCheckoutDocType] = useState("04"); // 04 Tiquete, 01 Factura, 00 Interno
  const [checkoutPaymentMethod, setCheckoutPaymentMethod] = useState("01"); // 01 Efectivo, 02 Tarjeta, 04 SINPE
  const [checkoutAmountPaid, setCheckoutAmountPaid] = useState("");
  const [checkoutCustomer, setCheckoutCustomer] = useState({
    name: "Cliente Contado",
    id_number: "",
    email: "",
    id_type: "01"
  });
  const [checkoutLoading, setCheckoutLoading] = useState(false);

  // AI Assistant State
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiMessages, setAiMessages] = useState([{
    role: "assistant",
    text: "¡Hola! Soy Aura POS AI. Puedo agregar productos por nombre o código, aplicar descuentos, cambiar mesas o consultar stock. Para pagar, usa el botón COBRAR."
  }]);
  const [isListening, setIsListening] = useState(false);

  // Sales & History State
  const [salesHistory, setSalesHistory] = useState([]);
  const [salesSearch, setSalesSearch] = useState("");
  const [salesDateFilter, setSalesDateFilter] = useState("");
  const [salesPage, setSalesPage] = useState(1);
  const [dashboardStats, setDashboardStats] = useState(null);
  const searchInputRef = useRef(null);

  // Close all modals helper (used on ESC)
  const closeAllModals = useCallback(() => {
    setShowCheckoutModal(false);
    setShowPinModal(false);
    setShowShiftModal(false);
    setShowAiDrawer(false);
    setShowReceiptModal(false);
    setShowProductModal(false);
    setWeightModalProduct(null);
    setShowScannerModal(false);
    setShowQrModal(false);
    setShowMobileMore(false);
    setMobileCartDrawerOpen(false);
    setDiscountModalOpen(false);
    setCustomerModalOpen(false);
    setPriceModal(prev => ({
      ...prev,
      open: false
    }));
    setStockModal(prev => ({
      ...prev,
      open: false
    }));
    setConfirmModal(prev => ({
      ...prev,
      open: false
    }));
    setVoidSaleModal(prev => ({
      ...prev,
      open: false
    }));
  }, []);

  // Keyboard Shortcuts & Barcode Scanner Listener (<50ms timing: FASE 4.8 & 4.9)
  useEffect(() => {
    let lastKeyTime = 0;
    let barcodeBuffer = "";
    const handleGlobalKeyDown = e => {
      if (!isAuthenticated) return;

      // ESC closes any open modal
      if (e.key === "Escape") {
        closeAllModals();
        return;
      }

      // F9 or Ctrl+Enter triggers checkout (FASE 4.9: reemplaza F12)
      if (e.key === "F9" || e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        if (cartItems.length > 0) openCheckout();
        return;
      }

      // F2 focuses search (only on non-touch devices)
      if (e.key === "F2" && !('ontouchstart' in window)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      // Fast keystrokes (< 50ms) -> barcode scanner buffer
      const now = Date.now();
      const timeDiff = now - lastKeyTime;
      lastKeyTime = now;
      if (e.key === "Enter") {
        if (barcodeBuffer.length >= 3) {
          e.preventDefault();
          const code = barcodeBuffer.trim();
          barcodeBuffer = "";
          handleBarcodeScanned(code);
          searchInputRef.current?.focus();
        } else {
          barcodeBuffer = "";
        }
        return;
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (timeDiff > 50) {
          barcodeBuffer = e.key;
        } else {
          barcodeBuffer += e.key;
        }
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [cartItems, isAuthenticated, closeAllModals]);

  // Supermarket Omnichannel Camera Scanner Lifecycle (Html5Qrcode)
  useEffect(() => {
    if (!showScannerModal) {
      if (html5QrCodeRef.current) {
        try {
          html5QrCodeRef.current.stop().then(() => {
            try {
              html5QrCodeRef.current.clear();
            } catch (e) {}
            html5QrCodeRef.current = null;
          }).catch(() => {
            html5QrCodeRef.current = null;
          });
        } catch (e) {
          html5QrCodeRef.current = null;
        }
      }
      return;
    }
    let isMounted = true;
    const startScanner = async () => {
      setTimeout(async () => {
        if (!isMounted) return;
        const el = document.getElementById("supermarket-scanner-view");
        if (!el || !window.Html5Qrcode) return;
        try {
          if (html5QrCodeRef.current) {
            try {
              await html5QrCodeRef.current.stop();
            } catch (e) {}
          }
          const scanner = new window.Html5Qrcode("supermarket-scanner-view");
          html5QrCodeRef.current = scanner;
          const qrBoxSize = (viewfinderWidth, viewfinderHeight) => {
            const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
            return {
              width: Math.floor(minEdge * 0.78),
              height: Math.floor(minEdge * 0.78)
            };
          };
          await scanner.start({
            facingMode: "environment"
          }, {
            fps: 25,
            qrbox: qrBoxSize,
            aspectRatio: 1.0
          }, decodedText => {
            handleBarcodeScanned(decodedText);
          }, () => {} // frame mismatch ignore
          );
        } catch (err) {
          console.warn("Scanner camera init notice:", err);
        }
      }, 300);
    };
    startScanner();
    return () => {
      isMounted = false;
      if (html5QrCodeRef.current) {
        try {
          html5QrCodeRef.current.stop().then(() => {
            try {
              html5QrCodeRef.current.clear();
            } catch (e) {}
            html5QrCodeRef.current = null;
          }).catch(() => {
            html5QrCodeRef.current = null;
          });
        } catch (e) {
          html5QrCodeRef.current = null;
        }
      }
    };
  }, [showScannerModal]);

  // Initial Auth Check & Tenant App Loading
  useEffect(() => {
    const initApp = async () => {
      const token = localStorage.getItem("auraflow_pos_token");
      if (!token) {
        setIsAuthenticated(false);
        setAuthChecking(false);
        return;
      }
      try {
        const res = await fetch("/api/auth/tenant-info");
        if (res.ok) {
          const data = await res.json();
          setTenant(data.tenant);
          setUser(data.user);
          setIsAuthenticated(true);
          await loadConfig();
          await loadCategories();
          await loadProducts(data.tenant.business_type);
          await loadTables();
          await checkHacienda();
          if (data.user?.role === "admin") {
            try {
              const uRes = await fetch("/api/users");
              if (uRes.ok) {
                const uData = await uRes.json();
                setUsers(uData.users || []);
              }
            } catch (e) {}
          }
        } else {
          localStorage.removeItem("auraflow_pos_token");
          setIsAuthenticated(false);
        }
      } catch (e) {
        setIsAuthenticated(false);
      } finally {
        setAuthChecking(false);
      }
    };
    initApp();
  }, []);
  const loadConfig = async () => {
    setConfigLoading(true);
    setConfigError(null);
    try {
      const res = await fetch("/api/config");
      if (!res.ok) throw new Error("Error al obtener la configuración del negocio");
      const data = await res.json();
      setConfig(data.config);
    } catch (e) {
      console.error(e);
      setConfigError("No se pudo cargar la configuración del negocio. Revisa la conexión.");
    } finally {
      setConfigLoading(false);
    }
  };
  const submitLogin = async e => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    const fd = new FormData(e.target);
    try {
      const res = await fetch("/api/auth/login-tenant", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email: fd.get("email"),
          password: fd.get("password")
        })
      });
      const data = await res.json();
      if (data.ok) {
        localStorage.setItem("auraflow_pos_token", data.token);
        setTenant(data.tenant);
        setUser(data.user);
        setIsAuthenticated(true);
        await loadConfig();
        await loadCategories();
        await loadProducts(data.tenant.business_type);
        await loadTables();
        await checkHacienda();
      } else {
        setAuthError(data.error || "Credenciales incorrectas");
      }
    } catch (err) {
      setAuthError("Error de red conectando con el servidor");
    } finally {
      setAuthLoading(false);
    }
  };
  const handleDemoLogin = async () => {
    setAuthError("");
    setAuthLoading(true);
    try {
      const res = await fetch("/api/auth/demo", {
        method: "POST"
      });
      const data = await res.json();
      if (data.ok) {
        localStorage.setItem("auraflow_pos_token", data.token);
        setTenant(data.tenant);
        setUser(data.user);
        setIsAuthenticated(true);
        await loadConfig();
        await loadCategories();
        await loadProducts(data.tenant.business_type);
        await loadTables();
        await checkHacienda();
      } else {
        setAuthError(data.error || "No se pudo iniciar sesión demo");
      }
    } catch (err) {
      setAuthError("Error de conexión al cargar demo");
    } finally {
      setAuthLoading(false);
    }
  };
  const submitRegister = async e => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    const fd = new FormData(e.target);
    const payload = {
      business_name: fd.get("business_name"),
      business_type: fd.get("business_type"),
      email: fd.get("email"),
      password: fd.get("password"),
      admin_pin: fd.get("admin_pin")
    };
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.ok) {
        localStorage.setItem("auraflow_pos_token", data.token);
        setTenant(data.tenant);
        setUser(data.user);
        setIsAuthenticated(true);
        await loadConfig();
        await loadCategories();
        await loadProducts(data.tenant.business_type);
        await loadTables();
        await checkHacienda();
      } else {
        setAuthError(data.error || "Error en el registro");
      }
    } catch (err) {
      setAuthError("Error de conexión durante el registro");
    } finally {
      setAuthLoading(false);
    }
  };
  const handleLogoutTenant = () => {
    localStorage.removeItem("auraflow_pos_token");
    setIsAuthenticated(false);
    setUser(null);
    setTenant(null);
    setCurrentOrder(null);
    setCartItems([]);
    setShift(null);
  };
  useEffect(() => {
    window.__posHandleLogout = handleLogoutTenant;
    return () => {
      window.__posHandleLogout = null;
    };
  }, []);
  const loadCategories = async () => {
    try {
      const res = await fetch("/api/categories");
      const data = await res.json();
      setCategories(data.categories || []);
    } catch (e) {
      console.error(e);
    }
  };
  const loadProducts = async bType => {
    try {
      const url = bType ? `/api/products?business_type=${bType}` : "/api/products";
      const res = await fetch(url);
      const data = await res.json();
      setProducts(data.products || []);
    } catch (e) {
      console.error(e);
    }
  };
  const loadTables = async () => {
    try {
      const res = await fetch("/api/tables");
      const data = await res.json();
      setTables(data.tables || []);
    } catch (e) {
      console.error(e);
    }
  };
  const loadCurrentOrder = useCallback(async (tableId = null) => {
    try {
      const url = tableId ? `/api/orders/current?table_id=${tableId}` : "/api/orders/current";
      const res = await fetch(url);
      const data = await res.json();
      setCurrentOrder(data.order);
      setCartItems(data.items || []);
    } catch (e) {
      console.error(e);
    }
  }, []);
  const checkHacienda = async () => {
    try {
      const res = await fetch("/api/hacienda/status");
      const data = await res.json();
      setHaciendaOnline(Boolean(data.online));
    } catch (e) {
      setHaciendaOnline(false);
    }
  };
  const loadSalesHistory = async () => {
    try {
      let url = "/api/sales?limit=50";
      if (salesDateFilter) url += `&date=${salesDateFilter}`;
      const res = await fetch(url);
      const data = await res.json();
      setSalesHistory(data.sales || []);
      const statsRes = await fetch("/api/dashboard/stats");
      const statsData = await statsRes.json();
      setDashboardStats(statsData);
      setShift(statsData.openShift || null);
    } catch (e) {
      console.error(e);
    }
  };
  const loadKdsOrders = async () => {
    try {
      const res = await fetch("/api/kds/orders");
      const data = await res.json();
      setKdsOrders(data.orders || []);
    } catch (e) {
      console.error(e);
    }
  };
  useEffect(() => {
    if (isAuthenticated) {
      loadCurrentOrder();
      loadSalesHistory();
      const interval = setInterval(() => {
        if (activeTab === "kds") loadKdsOrders();
      }, 5000);
      return () => clearInterval(interval);
    }
  }, [isAuthenticated, activeTab, loadCurrentOrder]);
  const handleBarcodeScanned = code => {
    if (!code) return;
    const now = Date.now();
    // Debounce duplicate scans of exact same code within 1100ms
    if (code === lastScannedCodeRef.current && now - lastScannedTimeRef.current < 1100) {
      return;
    }
    lastScannedCodeRef.current = code;
    lastScannedTimeRef.current = now;
    const match = findProductByScannedCode(code, products);
    if (match && match.product) {
      playSound("supermarket");
      setScanFlash(true);
      setTimeout(() => setScanFlash(false), 300);
      const qty = match.quantity || 1;
      setLastScannedItem({
        name: match.product.name,
        price: match.product.price,
        qty,
        method: match.method,
        time: now
      });
      handleAddToCart(match.product, qty, "", match.isWeight);
      addToast(`✓ ${match.product.name} (${qty > 1 ? qty + ' ' + (match.product.unit || 'un') : '1'}) — ₡${(match.product.price * qty).toLocaleString("es-CR")}`, "success");
    } else {
      playSound("error");
      addToast(`❌ Código/QR "${String(code).substring(0, 30)}" no encontrado en el catálogo`, "error");
    }
  };

  // Add product to cart
  const handleAddToCart = async (product, qty = 1, notes = "", skipWeightCheck = false) => {
    if (product.unit === "kg" && !weightModalProduct && !skipWeightCheck) {
      setWeightModalProduct(product);
      setWeightInput("1.00");
      return;
    }
    try {
      const res = await fetch("/api/orders/items", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          order_id: currentOrder?.id,
          product_id: product.id,
          quantity: qty,
          notes
        })
      });
      const data = await res.json();
      if (data.ok) {
        playSound("beep");
        setCurrentOrder(data.order);
        setCartItems(data.items);
      } else {
        addToast(data.error || "Error al agregar ítem", "error");
      }
    } catch (e) {
      playSound("error");
      addToast("Error de red al agregar producto", "error");
    }
  };
  const confirmWeightAdd = () => {
    if (!weightModalProduct) return;
    const qty = parseFloat(weightInput) || 1;
    handleAddToCart(weightModalProduct, qty);
    setWeightModalProduct(null);
  };

  // Update item quantity with stepper (+1 / +0.1kg)
  const handleUpdateItemQty = async (itemId, newQty) => {
    try {
      const res = await fetch(`/api/orders/items/${itemId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          quantity: newQty
        })
      });
      const data = await res.json();
      if (data.ok) {
        playSound("beep");
        setCurrentOrder(data.order);
        setCartItems(data.items);
      }
    } catch (e) {
      console.error(e);
    }
  };
  const handleRemoveItem = async itemId => {
    try {
      const res = await fetch(`/api/orders/items/${itemId}`, {
        method: "DELETE"
      });
      const data = await res.json();
      if (data.ok) {
        setCurrentOrder(data.order);
        setCartItems(data.items);
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Clear cart with custom confirmation modal (FASE 4.4)
  const handleClearOrder = () => {
    if (!currentOrder || cartItems.length === 0) return;
    setConfirmModal({
      open: true,
      title: "Vaciar Carrito",
      message: "¿Deseas eliminar todos los productos de la orden actual?",
      onConfirm: async () => {
        try {
          const res = await fetch("/api/orders/clear", {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              order_id: currentOrder.id
            })
          });
          const data = await res.json();
          if (data.ok) {
            setCurrentOrder(data.order);
            setCartItems([]);
            addToast("Carrito vaciado correctamente", "info");
          }
        } catch (e) {
          addToast("Error al vaciar orden", "error");
        }
      }
    });
  };

  // Apply discount with role-aware modal (FASE 2.5 & 4.4)
  const openDiscountModal = () => {
    setDiscountInput(String(currentOrder?.discount || "10"));
    setDiscountModalOpen(true);
  };
  const confirmDiscount = async () => {
    const p = parseFloat(discountInput) || 0;
    if (p < 0 || p > 100) {
      addToast("El descuento debe estar entre 0 y 100%", "error");
      return;
    }
    if (user?.role === "cashier" && p > 10) {
      addToast("El descuento máximo permitido para cajeros es del 10%", "error");
      return;
    }
    try {
      const res = await fetch("/api/orders/discount", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          order_id: currentOrder?.id,
          percent: p
        })
      });
      const data = await res.json();
      if (data.ok) {
        setCurrentOrder(data.order);
        setDiscountModalOpen(false);
        addToast(`Descuento de ${p}% aplicado`, "success");
      } else {
        addToast(data.error || "Error al aplicar descuento", "error");
      }
    } catch (e) {
      addToast("Error de red", "error");
    }
  };

  // Customer modal for order
  const openCustomerModal = () => {
    setCustomerForm({
      name: currentOrder?.customer_name || "Cliente Contado",
      id_number: currentOrder?.customer_id || "",
      id_type: currentOrder?.customer_id_type || "01",
      email: currentOrder?.customer_email || ""
    });
    setCustomerModalOpen(true);
  };
  const confirmCustomer = async () => {
    try {
      const res = await fetch("/api/orders/customer", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          order_id: currentOrder?.id,
          customer_name: customerForm.name || "Cliente Contado",
          customer_id: customerForm.id_number || "",
          customer_id_type: customerForm.id_type || "01",
          customer_email: customerForm.email || ""
        })
      });
      const data = await res.json();
      if (data.ok) {
        setCurrentOrder(data.order);
        setCustomerModalOpen(false);
        addToast("Cliente asignado a la orden", "success");
      }
    } catch (e) {
      addToast("Error al guardar cliente", "error");
    }
  };

  // KDS: Send to Kitchen Button (FASE 4.14)
  const handleSendToKitchen = async () => {
    if (!currentOrder || cartItems.length === 0) return;
    try {
      const res = await fetch(`/api/orders/${currentOrder.id}/send-to-kitchen`, {
        method: "POST"
      });
      const d = await res.json();
      if (d.ok) {
        playSound("success");
        addToast("¡Comanda enviada a cocina!", "success");
        loadCurrentOrder();
      } else {
        addToast(d.error || "Error enviando a cocina", "error");
      }
    } catch (err) {
      addToast("Error de red enviando a cocina", "error");
    }
  };

  // Switch business mode in Settings only (FASE 4.3)
  const handleSwitchBusinessType = newType => {
    setConfirmModal({
      open: true,
      title: "Cambiar Giro del Negocio",
      message: `¿Estás seguro de cambiar el tipo de negocio a '${newType}'? Esto afectará los impuestos por defecto y el 10% de servicio de restaurante.`,
      onConfirm: async () => {
        try {
          const res = await fetch("/api/config", {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              business_type: newType
            })
          });
          const data = await res.json();
          if (data.ok) {
            setConfig(data.config);
            loadProducts(newType);
            setSelectedCategory("all");
            playSound("success");
            addToast("Giro de negocio actualizado", "success");
          }
        } catch (e) {
          addToast("Error al cambiar giro", "error");
        }
      }
    });
  };

  // Open Checkout (FASE 4.5: initialize customer from order)
  const openCheckout = () => {
    if (cartItems.length === 0) return;
    setCheckoutAmountPaid(currentOrder?.total?.toString() || "");
    setCheckoutCustomer({
      name: currentOrder?.customer_name || "Cliente Contado",
      id_number: currentOrder?.customer_id || "",
      email: currentOrder?.customer_email || "",
      id_type: currentOrder?.customer_id_type || "01"
    });
    setShowCheckoutModal(true);
  };
  const loadReceipt = async saleId => {
    try {
      const res = await fetch(`/api/sales/${saleId}/receipt-html`);
      if (!res.ok) throw new Error("No se pudo obtener el comprobante");
      const html = await res.text();
      setReceiptHtmlContent(html);
      const blob = new Blob([html], {
        type: "text/html;charset=utf-8"
      });
      const url = URL.createObjectURL(blob);
      setReceiptBlobUrl(url);
      setShowReceiptModal(true);
    } catch (err) {
      addToast("Error al cargar el recibo", "error");
    }
  };
  const handleDownloadCsv = async () => {
    try {
      const res = await fetch("/api/reports/sales-csv");
      if (!res.ok) throw new Error("No se pudo descargar el reporte");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Exportar_Ventas_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      addToast("Reporte CSV descargado con éxito", "success");
    } catch (err) {
      addToast("Error al exportar CSV: " + err.message, "error");
    }
  };

  // Execute Checkout
  const handleConfirmCheckout = async () => {
    // FASE 4.5: Validación estricta para Factura Electrónica (01)
    if (checkoutDocType === "01") {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!checkoutCustomer.name || checkoutCustomer.name === "Cliente Contado" || !checkoutCustomer.id_number || !emailRegex.test(checkoutCustomer.email || "")) {
        addToast("Para Factura Electrónica (01) es obligatorio nombre, cédula y correo válido.", "error");
        return;
      }
    }
    setCheckoutLoading(true);
    try {
      const res = await fetch("/api/orders/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          order_id: currentOrder.id,
          doc_type: checkoutDocType,
          payment_method: checkoutPaymentMethod,
          amount_paid: parseFloat(checkoutAmountPaid) || currentOrder.total,
          customer: checkoutCustomer,
          terminal_id: terminalId
        })
      });
      const data = await res.json();
      if (data.ok) {
        playSound("success");
        setShowCheckoutModal(false);
        setMobileCartDrawerOpen(false);

        // FASE 4.5: Reiniciar checkoutCustomer tras cada venta
        setCheckoutCustomer({
          name: "Cliente Contado",
          id_number: "",
          email: "",
          id_type: "01"
        });
        await loadReceipt(data.sale.id);
        loadCurrentOrder();
        loadTables();
      } else {
        addToast(data.error || "Error al procesar el pago", "error");
      }
    } catch (e) {
      addToast("Error de conexión durante el cobro.", "error");
    } finally {
      setCheckoutLoading(false);
    }
  };

  // Void Sale / Nota de Crédito (FASE 2.6 & 4.10)
  const openVoidSaleModal = sale => {
    setVoidSaleModal({
      open: true,
      sale,
      reason: "Devolución o anulación por el cliente"
    });
  };
  const confirmVoidSale = async () => {
    if (!voidSaleModal.sale) return;
    try {
      const res = await fetch(`/api/sales/${voidSaleModal.sale.id}/void`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          reason: voidSaleModal.reason
        })
      });
      const data = await res.json();
      if (data.ok) {
        playSound("success");
        addToast(`Venta anulada con Nota de Crédito: ${data.creditNote.consecutive}`, "success");
        setVoidSaleModal({
          open: false,
          sale: null,
          reason: ""
        });
        loadSalesHistory();
      } else {
        addToast(data.error || "Error al anular venta", "error");
      }
    } catch (err) {
      addToast("Error de red al anular venta", "error");
    }
  };

  // Quick PIN Switch
  const handlePinSwitch = async pin => {
    try {
      const targetUser = selectedPinUsername || user?.username || "admin";
      const res = await fetch("/api/auth/pin-switch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          pin,
          username: targetUser
        })
      });
      const data = await res.json();
      if (data.ok) {
        playSound("success");
        setUser(data.user);
        setShowPinModal(false);
        addToast(`Sesión cambiada a: ${data.user.name} (${data.user.role})`, "success");
      } else {
        addToast(data.error || "PIN inválido", "error");
      }
    } catch (e) {
      addToast("Error de conexión al verificar PIN", "error");
    }
  };

  // AI Prompt Handling (FASE 3.1 & 3.5: Voice only populates input)
  const handleSendAiPrompt = async textToSend => {
    const promptText = textToSend || aiPrompt;
    if (!promptText.trim()) return;
    setAiMessages(prev => [...prev, {
      role: "user",
      text: promptText
    }]);
    setAiPrompt("");
    setAiLoading(true);
    try {
      const res = await fetch("/api/ai/command", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          prompt: promptText,
          order_id: currentOrder?.id
        })
      });
      const data = await res.json();
      if (data.ok) {
        playSound("success");
        setAiMessages(prev => [...prev, {
          role: "assistant",
          text: data.reply,
          toolCalls: data.toolCalls
        }]);
        if (data.order) setCurrentOrder(data.order);
        if (data.items) setCartItems(data.items);
        loadProducts(config?.business_type);
        loadTables();
      } else {
        setAiMessages(prev => [...prev, {
          role: "assistant",
          text: "Error: " + (data.error || "Fallo en copiloto IA")
        }]);
      }
    } catch (e) {
      setAiMessages(prev => [...prev, {
        role: "assistant",
        text: "Error de red al consultar el asistente IA."
      }]);
    } finally {
      setAiLoading(false);
    }
  };

  // Speech Recognition (FASE 3.5: Dictation places text in input and requires confirmation with Enter or click)
  const toggleSpeechRecognition = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      addToast("Tu navegador no soporta reconocimiento de voz nativo.", "error");
      return;
    }
    if (isListening) {
      setIsListening(false);
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.lang = "es-CR";
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.onstart = () => setIsListening(true);
    recognition.onend = () => setIsListening(false);
    recognition.onerror = () => setIsListening(false);
    recognition.onresult = event => {
      const transcript = event.results[0][0].transcript;
      setAiPrompt(transcript);
      // FASE 3.5: No envía solo; coloca el texto en el input para que el usuario confirme
      addToast("Texto dictado listo. Presiona Enter o el botón para enviar.", "info");
    };
    recognition.start();
  };

  // Filtered Products for Catalog
  const filteredProducts = useMemo(() => {
    return products.filter(p => {
      const matchCat = selectedCategory === "all" || p.category_id === Number(selectedCategory);
      const matchSearch = !searchQuery || p.name.toLowerCase().includes(searchQuery.toLowerCase()) || p.barcode?.includes(searchQuery) || p.sku?.toLowerCase().includes(searchQuery.toLowerCase());
      return matchCat && matchSearch;
    });
  }, [products, selectedCategory, searchQuery]);

  // Paginated Sales History
  const filteredSales = useMemo(() => {
    return salesHistory.filter(s => {
      const matchSearch = !salesSearch || s.consecutive.toLowerCase().includes(salesSearch.toLowerCase()) || s.customer_name.toLowerCase().includes(salesSearch.toLowerCase());
      return matchSearch;
    });
  }, [salesHistory, salesSearch]);
  const pagedSales = useMemo(() => {
    const start = (salesPage - 1) * 15;
    return filteredSales.slice(start, start + 15);
  }, [filteredSales, salesPage]);

  // Business Types configuration
  const bTypes = {
    supermarket: {
      label: "Supermercado & Abarrotes",
      icon: "🛒",
      badge: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30"
    },
    restaurant: {
      label: "Restaurante & Cafetería",
      icon: "🍽️",
      badge: "bg-amber-500/20 text-amber-300 border-amber-500/30"
    },
    retail: {
      label: "Tienda & Moda Retail",
      icon: "👗",
      badge: "bg-purple-500/20 text-purple-300 border-purple-500/30"
    },
    services: {
      label: "Taller & Servicios",
      icon: "🔧",
      badge: "bg-blue-500/20 text-blue-300 border-blue-500/30"
    }
  };
  if (authChecking) {
    return /*#__PURE__*/React.createElement("div", {
      className: "min-h-screen bg-slate-950 flex items-center justify-center text-slate-400 text-xs"
    }, /*#__PURE__*/React.createElement("div", {
      className: "flex flex-col items-center gap-3"
    }, /*#__PURE__*/React.createElement("div", {
      className: "w-8 h-8 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin"
    }), /*#__PURE__*/React.createElement("span", null, "Iniciando AuraFlow POS...")));
  }

  // LOGIN / REGISTER SCREENS
  if (!isAuthenticated) {
    return /*#__PURE__*/React.createElement("div", {
      className: "min-h-screen bg-slate-950 flex items-center justify-center p-4"
    }, /*#__PURE__*/React.createElement(ToastContainer, {
      toasts: toasts,
      removeToast: removeToast
    }), /*#__PURE__*/React.createElement("div", {
      className: "w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl"
    }, /*#__PURE__*/React.createElement("div", {
      className: "flex items-center justify-center gap-2 mb-6"
    }, /*#__PURE__*/React.createElement("div", {
      className: "w-10 h-10 bg-indigo-600 rounded-xl flex items-center justify-center font-black text-white text-xl shadow-lg shadow-indigo-600/30"
    }, "A"), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h1", {
      className: "text-lg font-bold text-white leading-tight"
    }, "AuraFlow POS"), /*#__PURE__*/React.createElement("p", {
      className: "text-[11px] text-slate-400"
    }, "Facturaci\xF3n DGT v4.4 \u2022 Copiloto IA"))), /*#__PURE__*/React.createElement("div", {
      className: "flex border-b border-slate-800 mb-6"
    }, /*#__PURE__*/React.createElement("button", {
      onClick: () => {
        setAuthMode("login");
        setAuthError("");
      },
      className: `flex-1 pb-3 text-xs font-bold transition border-b-2 ${authMode === 'login' ? 'border-indigo-500 text-white' : 'border-transparent text-slate-400 hover:text-slate-200'}`
    }, "Iniciar Sesi\xF3n"), /*#__PURE__*/React.createElement("button", {
      onClick: () => {
        setAuthMode("register");
        setAuthError("");
      },
      className: `flex-1 pb-3 text-xs font-bold transition border-b-2 ${authMode === 'register' ? 'border-indigo-500 text-white' : 'border-transparent text-slate-400 hover:text-slate-200'}`
    }, "Crear Nuevo Negocio")), authError && /*#__PURE__*/React.createElement("div", {
      className: "p-3 bg-rose-500/15 border border-rose-500/30 rounded-xl text-rose-300 text-xs mb-4"
    }, authError), authMode === "login" ? /*#__PURE__*/React.createElement("form", {
      onSubmit: submitLogin,
      className: "space-y-4 text-xs"
    }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "Correo Electr\xF3nico:"), /*#__PURE__*/React.createElement("input", {
      required: true,
      type: "email",
      name: "email",
      defaultValue: "demo@auraflowtech.lat",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-indigo-500"
    })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "Contrase\xF1a:"), /*#__PURE__*/React.createElement("input", {
      required: true,
      type: "password",
      name: "password",
      defaultValue: "demo1234",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-indigo-500"
    })), /*#__PURE__*/React.createElement("button", {
      type: "submit",
      disabled: authLoading,
      className: "w-full py-3 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-bold rounded-xl shadow-lg shadow-indigo-600/30 transition text-xs"
    }, authLoading ? "Verificando..." : "Entrar al Sistema"), /*#__PURE__*/React.createElement("div", {
      className: "pt-2 border-t border-slate-800 text-center"
    }, /*#__PURE__*/React.createElement("button", {
      type: "button",
      onClick: handleDemoLogin,
      className: "w-full py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition"
    }, "\uD83D\uDE80 Probar Demo R\xE1pido (Modo Viewer)"))) : /*#__PURE__*/React.createElement("form", {
      onSubmit: submitRegister,
      className: "space-y-3.5 text-xs"
    }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "Nombre Comercial del Negocio:"), /*#__PURE__*/React.createElement("input", {
      required: true,
      name: "business_name",
      placeholder: "Ej: Soda & Cafeter\xEDa El Valle",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
    })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "Giro de Actividad:"), /*#__PURE__*/React.createElement("select", {
      name: "business_type",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
    }, /*#__PURE__*/React.createElement("option", {
      value: "supermarket"
    }, "Supermercado & Abarrotes"), /*#__PURE__*/React.createElement("option", {
      value: "restaurant"
    }, "Restaurante & Cafeter\xEDa"), /*#__PURE__*/React.createElement("option", {
      value: "retail"
    }, "Tienda & Ropa Retail"), /*#__PURE__*/React.createElement("option", {
      value: "services"
    }, "Taller & Servicios"))), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "Correo Electr\xF3nico:"), /*#__PURE__*/React.createElement("input", {
      required: true,
      type: "email",
      name: "email",
      placeholder: "admin@comercio.cr",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
    })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "Contrase\xF1a (m\xEDnimo 8 caracteres):"), /*#__PURE__*/React.createElement("input", {
      required: true,
      minLength: "8",
      type: "password",
      name: "password",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
    })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
      className: "block text-slate-300 font-semibold mb-1"
    }, "PIN del Administrador (4 a 6 d\xEDgitos, no 1234):"), /*#__PURE__*/React.createElement("input", {
      required: true,
      minLength: "4",
      maxLength: "6",
      type: "password",
      name: "admin_pin",
      placeholder: "Ej: 9876",
      className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
    })), /*#__PURE__*/React.createElement("button", {
      type: "submit",
      disabled: authLoading,
      className: "w-full py-3 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-bold rounded-xl shadow-lg shadow-indigo-600/30 transition text-xs mt-2"
    }, authLoading ? "Creando Negocio..." : "Crear mi Negocio POS"))));
  }
  const currentBType = bTypes[config?.business_type] || bTypes.supermarket;
  return /*#__PURE__*/React.createElement("div", {
    className: "h-full flex flex-col bg-slate-950 text-slate-100 select-none overflow-hidden"
  }, /*#__PURE__*/React.createElement(ToastContainer, {
    toasts: toasts,
    removeToast: removeToast
  }), configError && /*#__PURE__*/React.createElement("div", {
    className: "bg-rose-950 border-b border-rose-800 p-2.5 text-xs text-rose-200 flex items-center justify-between px-4 z-50"
  }, /*#__PURE__*/React.createElement("span", null, "\u26A0\uFE0F ", configError), /*#__PURE__*/React.createElement("button", {
    onClick: loadConfig,
    className: "px-3 py-1 bg-rose-600 hover:bg-rose-700 font-bold rounded-lg text-white"
  }, "Reintentar")), /*#__PURE__*/React.createElement("header", {
    className: "safe-top safe-left safe-right bg-slate-900 border-b border-slate-800 px-3 sm:px-4 py-2 flex items-center justify-between shrink-0 gap-2"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2 min-w-0"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-8 h-8 sm:w-9 sm:h-9 bg-gradient-to-tr from-indigo-600 to-violet-500 rounded-lg flex items-center justify-center font-black text-white shadow-lg shadow-indigo-500/20 shrink-0 text-sm"
  }, "A"), /*#__PURE__*/React.createElement("div", {
    className: "min-w-0"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-1.5"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-xs sm:text-sm tracking-tight text-white truncate max-w-[140px] sm:max-w-xs"
  }, config?.business_name || "AuraFlow POS"), /*#__PURE__*/React.createElement("span", {
    className: `w-2.5 h-2.5 rounded-full shrink-0 ${haciendaOnline ? 'bg-emerald-400' : 'bg-amber-400'}`,
    title: haciendaOnline ? 'Facturador Hacienda Activo' : 'Hacienda Modo Local'
  })), /*#__PURE__*/React.createElement("div", {
    className: "text-[10px] sm:text-[11px] text-slate-400 hidden sm:flex items-center gap-1.5 truncate"
  }, /*#__PURE__*/React.createElement("span", {
    className: "truncate"
  }, config?.address || "Costa Rica"), /*#__PURE__*/React.createElement("span", null, "\u2022"), /*#__PURE__*/React.createElement("span", {
    className: haciendaOnline ? 'text-emerald-400' : 'text-amber-400'
  }, haciendaOnline ? 'Hacienda v4.4 Conectado' : 'Modo Local Simulado')))), /*#__PURE__*/React.createElement("div", {
    className: "hidden md:flex items-center bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setActiveTab("pos"),
    className: `px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'pos' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`
  }, "\uD83D\uDED2 POS"), config?.business_type === "restaurant" && /*#__PURE__*/React.createElement("button", {
    onClick: () => setActiveTab("tables"),
    className: `px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'tables' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`
  }, "\uD83C\uDF7D\uFE0F Mesas"), config?.business_type === "restaurant" && /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setActiveTab("kds");
      loadKdsOrders();
    },
    className: `px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'kds' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`
  }, "\uD83D\uDC68\u200D\uD83C\uDF73 KDS"), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setActiveTab("sales");
      loadSalesHistory();
    },
    className: `px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'sales' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`
  }, "\uD83D\uDCCA Ventas"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setActiveTab("products"),
    className: `px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'products' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`
  }, "\uD83D\uDCE6 Cat\xE1logo"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setActiveTab("settings"),
    className: `px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'settings' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`
  }, "\u2699\uFE0F Configuraci\xF3n")), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowAiDrawer(true),
    className: "pulse-ai px-2.5 sm:px-3 py-1.5 bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-600 hover:to-purple-700 text-white text-xs font-bold rounded-lg shadow-md flex items-center gap-1 transition active:scale-95 shrink-0",
    title: "Abrir Copiloto IA"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-sm"
  }, "\u2728"), /*#__PURE__*/React.createElement("span", {
    className: "hidden sm:inline"
  }, "Copiloto IA")), /*#__PURE__*/React.createElement("div", {
    className: "hidden sm:flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowPinModal(true),
    className: "px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 rounded-lg text-slate-300 text-xs font-semibold flex items-center gap-1.5 border border-slate-700/80",
    title: "Cambiar cajero con PIN"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDC64"), /*#__PURE__*/React.createElement("span", {
    className: "truncate max-w-[80px]"
  }, user?.name?.split(' ')[0] || 'Cajero')), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowShiftModal(true),
    className: `px-2.5 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition ${shift ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300' : 'bg-rose-950/40 border-rose-500/40 text-rose-300'}`
  }, /*#__PURE__*/React.createElement("span", {
    className: `w-2 h-2 rounded-full ${shift ? 'bg-emerald-400' : 'bg-rose-400'}`
  }), /*#__PURE__*/React.createElement("span", null, shift ? 'Caja Abierta' : 'Caja Cerrada')), /*#__PURE__*/React.createElement("button", {
    onClick: handleLogoutTenant,
    className: "px-2.5 py-1.5 bg-slate-800 hover:bg-rose-950 text-slate-300 hover:text-rose-300 rounded-lg text-xs font-semibold transition border border-slate-700/80",
    title: "Cerrar sesi\xF3n"
  }, "\uD83D\uDEAA")))), /*#__PURE__*/React.createElement("main", {
    className: "flex-1 flex overflow-hidden relative pb-[58px] md:pb-0"
  }, activeTab === "pos" && /*#__PURE__*/React.createElement("div", {
    className: "flex-1 flex flex-col md:flex-row overflow-hidden relative"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex-1 flex flex-col bg-slate-950 border-r border-slate-800 overflow-hidden"
  }, /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-900/60 border-b border-slate-800 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("div", {
    className: "relative flex-1"
  }, /*#__PURE__*/React.createElement("span", {
    className: "absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-sm"
  }, "\uD83D\uDD0D"), /*#__PURE__*/React.createElement("input", {
    ref: searchInputRef,
    type: "text",
    value: searchQuery,
    onChange: e => setSearchQuery(e.target.value),
    onKeyDown: e => {
      if (e.key === "Enter" && searchQuery.trim()) {
        e.preventDefault();
        handleBarcodeScanned(searchQuery.trim());
        setSearchQuery("");
      }
    },
    placeholder: "Buscar producto o escanear c\xF3digo/QR...",
    "aria-label": "Buscar producto o escanear c\xF3digo o QR",
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl pl-9 pr-10 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 font-medium"
  }), searchQuery && /*#__PURE__*/React.createElement("button", {
    onClick: () => setSearchQuery(""),
    className: "absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-white"
  }, "\u2715")), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setShowScannerModal(true),
    title: "Escanear C\xF3digo / QR con C\xE1mara (Modo Supermercado)",
    className: "px-3.5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-md shadow-indigo-600/30 transition shrink-0 active:scale-95"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-sm"
  }, "\uD83D\uDCF7"), /*#__PURE__*/React.createElement("span", {
    className: "hidden sm:inline"
  }, "Escanear"))), /*#__PURE__*/React.createElement("div", {
    className: "px-3 py-2 bg-slate-950 border-b border-slate-800/80 flex items-center gap-1.5 overflow-x-auto no-scrollbar"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setSelectedCategory("all"),
    className: `px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition ${selectedCategory === 'all' ? 'bg-indigo-600 text-white shadow' : 'bg-slate-900 text-slate-400 hover:text-slate-200'}`
  }, "Todos (", products.length, ")"), categories.map(c => /*#__PURE__*/React.createElement("button", {
    key: c.id,
    onClick: () => setSelectedCategory(String(c.id)),
    className: `px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition ${selectedCategory === String(c.id) ? 'bg-indigo-600 text-white shadow' : 'bg-slate-900 text-slate-400 hover:text-slate-200'}`
  }, c.name))), /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-3 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2.5 content-start"
  }, filteredProducts.map(p => /*#__PURE__*/React.createElement("div", {
    key: p.id,
    onClick: () => handleAddToCart(p),
    className: "bg-slate-900 border border-slate-800 hover:border-indigo-500/50 rounded-xl p-3 flex flex-col justify-between cursor-pointer active:scale-98 transition shadow-sm group"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    className: "flex items-start justify-between gap-1 mb-1"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-xs text-white group-hover:text-indigo-300 transition line-clamp-2"
  }, p.name), p.unit === "kg" && /*#__PURE__*/React.createElement("span", {
    className: "text-[10px] bg-amber-500/20 text-amber-300 px-1.5 py-0.5 rounded font-mono shrink-0"
  }, "kg")), /*#__PURE__*/React.createElement("div", {
    className: "text-[10px] text-slate-400 font-mono"
  }, p.sku || p.barcode || "")), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between mt-2 pt-2 border-t border-slate-800/60"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-sm text-emerald-400 font-mono"
  }, "\u20A1", Number(p.price).toLocaleString("es-CR")), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px] text-slate-500"
  }, "IVA ", p.tax_rate, "%")))))), /*#__PURE__*/React.createElement("div", {
    className: "hidden md:flex w-80 lg:w-96 flex-col bg-slate-900 border-l border-slate-800"
  }, /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-950 border-b border-slate-800 flex items-center justify-between"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-xs text-white"
  }, "Orden Actual #", currentOrder?.id || ""), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px] bg-slate-800 text-slate-300 px-2 py-0.5 rounded-full font-mono"
  }, cartItems.length, " \xEDtems")), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-1"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: openCustomerModal,
    className: "p-1.5 hover:bg-slate-800 rounded-lg text-slate-400 hover:text-white text-xs",
    title: "Asignar cliente"
  }, "\uD83D\uDC64"), /*#__PURE__*/React.createElement("button", {
    onClick: openDiscountModal,
    className: "p-1.5 hover:bg-slate-800 rounded-lg text-slate-400 hover:text-white text-xs",
    title: "Aplicar descuento"
  }, "\uD83C\uDFF7\uFE0F"), /*#__PURE__*/React.createElement("button", {
    onClick: handleClearOrder,
    className: "p-1.5 hover:bg-rose-950 rounded-lg text-slate-400 hover:text-rose-400 text-xs",
    title: "Vaciar orden"
  }, "\uD83D\uDDD1\uFE0F"))), currentOrder?.customer_name && currentOrder.customer_name !== "Cliente Contado" && /*#__PURE__*/React.createElement("div", {
    className: "px-3 py-1.5 bg-indigo-950/40 border-b border-indigo-900/40 text-[11px] text-indigo-300 flex items-center justify-between"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDC64 ", currentOrder.customer_name), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px] font-mono"
  }, currentOrder.customer_id || '')), /*#__PURE__*/React.createElement("div", {
    className: `flex-1 p-2 space-y-1.5 overflow-y-auto transition-all ${scanFlash ? 'ring-2 ring-emerald-400 bg-emerald-950/20' : ''}`
  }, cartItems.length === 0 ? /*#__PURE__*/React.createElement("div", {
    className: "h-48 flex flex-col items-center justify-center text-slate-500 text-xs"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDED2"), /*#__PURE__*/React.createElement("span", {
    className: "mt-1"
  }, "Carrito vac\xEDo")) : cartItems.map(it => {
    const step = it.barcode && products.find(p => p.id === it.product_id)?.unit === 'kg' ? 0.1 : 1;
    return /*#__PURE__*/React.createElement("div", {
      key: it.id,
      className: "p-2.5 bg-slate-950 rounded-xl border border-slate-800 flex items-center justify-between text-xs"
    }, /*#__PURE__*/React.createElement("div", {
      className: "flex-1 pr-2 min-w-0"
    }, /*#__PURE__*/React.createElement("div", {
      className: "font-bold text-white truncate"
    }, it.product_name), /*#__PURE__*/React.createElement("div", {
      className: "text-[10px] text-slate-400 font-mono"
    }, "\u20A1", Number(it.unit_price).toLocaleString("es-CR"), " c/u")), /*#__PURE__*/React.createElement("div", {
      className: "flex items-center gap-1 shrink-0"
    }, /*#__PURE__*/React.createElement("button", {
      onClick: () => handleUpdateItemQty(it.id, Math.max(0, it.quantity - step)),
      className: "w-11 h-11 bg-slate-800 hover:bg-slate-700 text-white rounded-lg flex items-center justify-center font-bold text-base transition active:scale-95",
      "aria-label": "Disminuir cantidad"
    }, "-"), /*#__PURE__*/React.createElement("span", {
      className: "w-10 text-center font-mono font-bold text-white"
    }, Number(it.quantity).toFixed(step < 1 ? 2 : 0)), /*#__PURE__*/React.createElement("button", {
      onClick: () => handleUpdateItemQty(it.id, it.quantity + step),
      className: "w-11 h-11 bg-slate-800 hover:bg-slate-700 text-white rounded-lg flex items-center justify-center font-bold text-base transition active:scale-95",
      "aria-label": "Aumentar cantidad"
    }, "+")), /*#__PURE__*/React.createElement("div", {
      className: "text-right pl-3 font-mono font-bold text-emerald-400 shrink-0"
    }, "\u20A1", Number(it.total).toLocaleString("es-CR")));
  })), /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-950 border-t border-slate-800 space-y-2"
  }, /*#__PURE__*/React.createElement("div", {
    className: "space-y-1 text-xs"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between text-slate-400"
  }, /*#__PURE__*/React.createElement("span", null, "Subtotal:"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono"
  }, "\u20A1", Number(currentOrder?.subtotal || 0).toLocaleString("es-CR"))), currentOrder?.discount > 0 && /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between text-indigo-400"
  }, /*#__PURE__*/React.createElement("span", null, "Descuento (", currentOrder.discount, "%):"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono"
  }, "-\u20A1", Number(currentOrder.discount_amount || 0).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between text-slate-400"
  }, /*#__PURE__*/React.createElement("span", null, "IVA:"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono"
  }, "\u20A1", Number(currentOrder?.tax || 0).toLocaleString("es-CR"))), currentOrder?.service_charge > 0 && /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between text-amber-400"
  }, /*#__PURE__*/React.createElement("span", null, "10% Servicio Ley:"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono"
  }, "\u20A1", Number(currentOrder.service_charge).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between text-sm font-bold text-white pt-1 border-t border-slate-800"
  }, /*#__PURE__*/React.createElement("span", null, "TOTAL:"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono text-emerald-400 text-base"
  }, "\u20A1", Number(currentOrder?.total || 0).toLocaleString("es-CR")))), config?.business_type === "restaurant" && /*#__PURE__*/React.createElement("button", {
    onClick: handleSendToKitchen,
    disabled: cartItems.length === 0,
    className: "w-full py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83C\uDF73"), /*#__PURE__*/React.createElement("span", null, "Enviar a Cocina")), /*#__PURE__*/React.createElement("button", {
    onClick: openCheckout,
    disabled: cartItems.length === 0,
    className: "w-full py-3.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-extrabold text-sm rounded-xl shadow-lg shadow-emerald-600/30 transition flex items-center justify-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDCB3 COBRAR"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono text-white text-base"
  }, "\u20A1", Number(currentOrder?.total || 0).toLocaleString("es-CR"))))), /*#__PURE__*/React.createElement("div", {
    className: "md:hidden fixed bottom-[58px] left-0 right-0 z-30 bg-indigo-600 text-white px-4 py-2.5 flex items-center justify-between shadow-2xl"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setMobileCartDrawerOpen(true),
    className: "flex items-center gap-2 text-left"
  }, /*#__PURE__*/React.createElement("span", {
    className: "bg-white/20 px-2.5 py-0.5 rounded-full text-xs font-bold font-mono"
  }, cartItems.length, " \xEDtems"), /*#__PURE__*/React.createElement("span", {
    className: "font-extrabold text-sm font-mono"
  }, "\u20A1", Number(currentOrder?.total || 0).toLocaleString("es-CR")), /*#__PURE__*/React.createElement("span", {
    className: "text-[11px] opacity-80 underline ml-1"
  }, "\u25B2 Ver orden")), /*#__PURE__*/React.createElement("button", {
    onClick: openCheckout,
    disabled: cartItems.length === 0,
    className: "px-5 py-2 bg-emerald-500 hover:bg-emerald-600 disabled:opacity-50 text-white font-black text-xs rounded-xl shadow-lg transition"
  }, "COBRAR"))), activeTab === "tables" && /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-4 overflow-y-auto bg-slate-950"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between mb-4"
  }, /*#__PURE__*/React.createElement("h2", {
    className: "text-base font-bold text-white"
  }, "Plano de Mesas"), /*#__PURE__*/React.createElement("button", {
    onClick: loadTables,
    className: "text-xs bg-slate-800 px-3 py-1.5 rounded-lg text-slate-300"
  }, "\uD83D\uDD04 Actualizar")), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3"
  }, tables.map(t => /*#__PURE__*/React.createElement("div", {
    key: t.id,
    onClick: () => {
      loadCurrentOrder(t.id);
      setActiveTab("pos");
    },
    className: `p-4 rounded-2xl border cursor-pointer transition ${t.status === 'ocupada' ? 'bg-amber-950/30 border-amber-500/50' : 'bg-slate-900 border-slate-800 hover:border-indigo-500'}`
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-black text-lg text-white"
  }, "Mesa ", t.number), /*#__PURE__*/React.createElement("span", {
    className: `px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${t.status === 'ocupada' ? 'bg-amber-500 text-slate-950' : 'bg-emerald-500/20 text-emerald-300'}`
  }, t.status)), /*#__PURE__*/React.createElement("div", {
    className: "text-xs text-slate-400 mt-2"
  }, t.zone, " \u2022 ", t.capacity, " personas"), t.order_total > 0 && /*#__PURE__*/React.createElement("div", {
    className: "text-sm font-mono font-bold text-emerald-400 mt-2"
  }, "\u20A1", Number(t.order_total).toLocaleString("es-CR")))))), activeTab === "kds" && /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-4 overflow-y-auto bg-slate-950"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between mb-4"
  }, /*#__PURE__*/React.createElement("h2", {
    className: "text-base font-bold text-white"
  }, "Comandas de Cocina (KDS)"), /*#__PURE__*/React.createElement("button", {
    onClick: loadKdsOrders,
    className: "text-xs bg-slate-800 px-3 py-1.5 rounded-lg text-slate-300"
  }, "\uD83D\uDD04 Refrescar")), kdsOrders.length === 0 ? /*#__PURE__*/React.createElement("div", {
    className: "h-64 flex flex-col items-center justify-center text-slate-500 border-2 border-dashed border-slate-800 rounded-3xl p-6 text-center"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-4xl mb-2"
  }, "\uD83C\uDF73"), /*#__PURE__*/React.createElement("p", {
    className: "font-bold text-sm text-slate-300"
  }, "No hay comandas pendientes"), /*#__PURE__*/React.createElement("p", {
    className: "text-xs text-slate-500 mt-1"
  }, "Los pedidos enviados a cocina aparecer\xE1n aqu\xED autom\xE1ticamente.")) : /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3"
  }, kdsOrders.map(order => {
    const minutesAgo = Math.floor((Date.now() - new Date(order.created_at).getTime()) / 60000);
    const isUrgent = minutesAgo >= 15;
    return /*#__PURE__*/React.createElement("div", {
      key: order.id,
      className: `rounded-2xl border flex flex-col justify-between overflow-hidden shadow-xl ${isUrgent ? 'bg-rose-950/20 border-rose-500/50' : 'bg-slate-900 border-slate-800'}`
    }, /*#__PURE__*/React.createElement("div", {
      className: "p-3 border-b border-slate-800 flex items-center justify-between bg-slate-950"
    }, /*#__PURE__*/React.createElement("span", {
      className: "font-black text-white"
    }, "Orden #", order.id, " ", order.table_name ? `(${order.table_name})` : ''), /*#__PURE__*/React.createElement("span", {
      className: `text-xs font-mono font-bold ${isUrgent ? 'text-rose-400 animate-pulse' : 'text-slate-400'}`
    }, "\u23F1\uFE0F ", minutesAgo >= 0 ? `${minutesAgo} min` : 'Ahora')), /*#__PURE__*/React.createElement("div", {
      className: "p-3 space-y-2 flex-1 overflow-y-auto max-h-60"
    }, order.items.map(it => /*#__PURE__*/React.createElement("div", {
      key: it.id,
      className: "flex items-center justify-between text-xs p-2 bg-slate-950 rounded-xl border border-slate-800"
    }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("span", {
      className: "font-bold text-indigo-300 font-mono mr-2"
    }, it.quantity, "x"), /*#__PURE__*/React.createElement("span", {
      className: "text-white font-medium"
    }, it.product_name), it.notes && /*#__PURE__*/React.createElement("div", {
      className: "text-[10px] text-amber-300 mt-0.5"
    }, "\u26A0\uFE0F ", it.notes)), /*#__PURE__*/React.createElement("span", {
      className: "text-[10px] uppercase font-bold text-slate-400"
    }, it.kitchen_status)))));
  }))), activeTab === "sales" && /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-4 overflow-y-auto bg-slate-950"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 mb-4"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h2", {
    className: "text-base font-bold text-white"
  }, "Historial de Ventas"), /*#__PURE__*/React.createElement("p", {
    className: "text-xs text-slate-400"
  }, "Comprobantes emitidos y notas de cr\xE9dito")), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: handleDownloadCsv,
    className: "px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-xs font-bold rounded-lg text-white flex items-center gap-1 shadow transition"
  }, "\uD83D\uDCCA Exportar ventas (CSV)"), /*#__PURE__*/React.createElement("button", {
    onClick: loadSalesHistory,
    className: "px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs font-semibold rounded-lg text-slate-200"
  }, "\uD83D\uDD04"))), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-1 sm:grid-cols-2 gap-2 mb-4"
  }, /*#__PURE__*/React.createElement("input", {
    type: "text",
    value: salesSearch,
    onChange: e => {
      setSalesSearch(e.target.value);
      setSalesPage(1);
    },
    placeholder: "Buscar por consecutivo o cliente...",
    "aria-label": "Buscar consecutivo o cliente",
    className: "bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
  }), /*#__PURE__*/React.createElement("input", {
    type: "date",
    value: salesDateFilter,
    onChange: e => {
      setSalesDateFilter(e.target.value);
      setSalesPage(1);
    },
    "aria-label": "Filtrar por fecha",
    className: "bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
  })), /*#__PURE__*/React.createElement("div", {
    className: "bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl"
  }, /*#__PURE__*/React.createElement("div", {
    className: "overflow-x-auto"
  }, /*#__PURE__*/React.createElement("table", {
    className: "w-full text-left text-xs"
  }, /*#__PURE__*/React.createElement("thead", {
    className: "bg-slate-950 text-slate-400 font-semibold border-b border-slate-800"
  }, /*#__PURE__*/React.createElement("tr", null, /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "CONSECUTIVO"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "FECHA"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "CLIENTE"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "TIPO"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "TOTAL"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "ESTADO"), /*#__PURE__*/React.createElement("th", {
    className: "p-3 text-right"
  }, "ACCIONES"))), /*#__PURE__*/React.createElement("tbody", {
    className: "divide-y divide-slate-800 text-slate-300"
  }, pagedSales.map(s => /*#__PURE__*/React.createElement("tr", {
    key: s.id,
    className: "hover:bg-slate-800/40"
  }, /*#__PURE__*/React.createElement("td", {
    className: "p-3 font-mono font-bold text-white"
  }, s.consecutive), /*#__PURE__*/React.createElement("td", {
    className: "p-3 text-slate-400"
  }, s.created_at), /*#__PURE__*/React.createElement("td", {
    className: "p-3"
  }, s.customer_name), /*#__PURE__*/React.createElement("td", {
    className: "p-3"
  }, /*#__PURE__*/React.createElement("span", {
    className: "bg-slate-800 text-slate-300 px-2 py-0.5 rounded text-[10px] font-bold"
  }, s.doc_type === "01" ? "Factura" : s.doc_type === "04" ? "Tiquete" : s.doc_type === "03" ? "Nota Crédito" : "Ticket Interno")), /*#__PURE__*/React.createElement("td", {
    className: "p-3 font-mono font-bold text-emerald-400"
  }, "\u20A1", Number(s.total).toLocaleString("es-CR")), /*#__PURE__*/React.createElement("td", {
    className: "p-3"
  }, s.is_voided ? /*#__PURE__*/React.createElement("span", {
    className: "bg-rose-500/20 text-rose-300 px-2 py-0.5 rounded text-[10px] font-bold"
  }, "ANULADA") : /*#__PURE__*/React.createElement("span", {
    className: "bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded text-[10px] font-bold uppercase"
  }, s.hacienda_status)), /*#__PURE__*/React.createElement("td", {
    className: "p-3 text-right space-x-1.5"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => loadReceipt(s.id),
    className: "px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded text-xs font-bold"
  }, "Recibo"), !s.is_voided && user?.role === "admin" && /*#__PURE__*/React.createElement("button", {
    onClick: () => openVoidSaleModal(s),
    className: "px-2.5 py-1 bg-rose-600/80 hover:bg-rose-600 text-white rounded text-xs font-bold"
  }, "Anular"))))))), /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-950 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400"
  }, /*#__PURE__*/React.createElement("span", null, "Total: ", filteredSales.length, " ventas"), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    disabled: salesPage <= 1,
    onClick: () => setSalesPage(p => Math.max(1, p - 1)),
    className: "px-3 py-1 bg-slate-800 disabled:opacity-40 rounded text-white"
  }, "Anterior"), /*#__PURE__*/React.createElement("span", {
    className: "py-1 px-2 font-mono"
  }, salesPage), /*#__PURE__*/React.createElement("button", {
    disabled: salesPage * 15 >= filteredSales.length,
    onClick: () => setSalesPage(p => p + 1),
    className: "px-3 py-1 bg-slate-800 disabled:opacity-40 rounded text-white"
  }, "Siguiente"))))), activeTab === "products" && /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-4 overflow-y-auto bg-slate-950"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between mb-4"
  }, /*#__PURE__*/React.createElement("h2", {
    className: "text-base font-bold text-white"
  }, "Cat\xE1logo de Productos & Inventario"), user?.role === "admin" && /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setEditingProduct(null);
      setShowProductModal(true);
    },
    className: "px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow"
  }, "+ Nuevo Producto")), /*#__PURE__*/React.createElement("div", {
    className: "bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl"
  }, /*#__PURE__*/React.createElement("div", {
    className: "overflow-x-auto"
  }, /*#__PURE__*/React.createElement("table", {
    className: "w-full text-left text-xs"
  }, /*#__PURE__*/React.createElement("thead", {
    className: "bg-slate-950 text-slate-400 font-semibold border-b border-slate-800"
  }, /*#__PURE__*/React.createElement("tr", null, /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "PRODUCTO"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "CABYS"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "TARIFA IVA"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "PRECIO"), /*#__PURE__*/React.createElement("th", {
    className: "p-3"
  }, "STOCK"), /*#__PURE__*/React.createElement("th", {
    className: "p-3 text-right"
  }, "ACCIONES"))), /*#__PURE__*/React.createElement("tbody", {
    className: "divide-y divide-slate-800 text-slate-300"
  }, filteredProducts.map(p => /*#__PURE__*/React.createElement("tr", {
    key: p.id,
    className: "hover:bg-slate-800/40"
  }, /*#__PURE__*/React.createElement("td", {
    className: "p-3"
  }, /*#__PURE__*/React.createElement("div", {
    className: "font-bold text-white"
  }, p.name), /*#__PURE__*/React.createElement("div", {
    className: "text-[10px] text-slate-500 font-mono"
  }, p.barcode || p.sku)), /*#__PURE__*/React.createElement("td", {
    className: "p-3 font-mono text-[11px] text-slate-300"
  }, p.cabys_code || "N/A"), /*#__PURE__*/React.createElement("td", {
    className: "p-3"
  }, p.tax_rate, "%"), /*#__PURE__*/React.createElement("td", {
    className: "p-3 font-mono text-emerald-400 font-bold"
  }, "\u20A1", Number(p.price).toLocaleString("es-CR")), /*#__PURE__*/React.createElement("td", {
    className: "p-3 font-mono"
  }, p.stock, " ", p.unit), /*#__PURE__*/React.createElement("td", {
    className: "p-3 text-right space-x-1.5"
  }, user?.role === "admin" && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("button", {
    onClick: () => setPriceModal({
      open: true,
      product: p,
      value: String(p.price)
    }),
    className: "px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs",
    title: "Editar precio"
  }, "\u20A1 Precio"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setStockModal({
      open: true,
      product: p,
      value: String(p.stock)
    }),
    className: "px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs",
    title: "Editar stock"
  }, "\uD83D\uDCE6 Stock"), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setEditingProduct(p);
      setShowProductModal(true);
    },
    className: "px-2 py-1 bg-indigo-600/80 hover:bg-indigo-600 text-white rounded text-xs",
    title: "Editar producto completo"
  }, "\u270F\uFE0F")))))))))), activeTab === "settings" && /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-4 max-w-xl mx-auto overflow-y-auto bg-slate-950"
  }, /*#__PURE__*/React.createElement("h2", {
    className: "text-base font-bold text-white mb-4"
  }, "Configuraci\xF3n del Negocio"), user?.role === "admin" && /*#__PURE__*/React.createElement("div", {
    className: "bg-slate-900 border border-slate-800 rounded-2xl p-4 mb-4"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "text-xs font-bold text-white mb-1"
  }, "Giro de Actividad del Negocio"), /*#__PURE__*/React.createElement("p", {
    className: "text-[11px] text-slate-400 mb-3"
  }, "Cambiar el giro ajusta las tarifas de IVA por defecto y activa el 10% de servicio en restaurante."), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-2 gap-2"
  }, Object.entries(bTypes).map(([k, val]) => /*#__PURE__*/React.createElement("button", {
    key: k,
    onClick: () => handleSwitchBusinessType(k),
    className: `p-3 rounded-xl border text-xs text-left font-bold transition flex items-center gap-2 ${config?.business_type === k ? 'bg-indigo-600/30 border-indigo-500 text-white shadow' : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'}`
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-lg"
  }, val.icon), /*#__PURE__*/React.createElement("span", null, val.label))))), /*#__PURE__*/React.createElement("div", {
    className: "bg-slate-900 border border-slate-800 rounded-2xl p-4 mb-4"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "text-xs font-bold text-white mb-1"
  }, "Men\xFA & Cat\xE1logo Digital QR"), /*#__PURE__*/React.createElement("p", {
    className: "text-[11px] text-slate-400 mb-3"
  }, "C\xF3digo QR oficial para mesas o vitrina"), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      const slug = tenant?.slug || "demo";
      setQrModalUrl(`${window.location.origin}/menu/${slug}`);
      setShowQrModal(true);
    },
    className: "px-4 py-2 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-xl text-xs transition"
  }, "\uD83D\uDCF2 Ver y Descargar C\xF3digo QR")), tenant?.slug === "demo" && user?.role === "admin" && /*#__PURE__*/React.createElement("div", {
    className: "bg-rose-950/20 border border-rose-500/30 rounded-2xl p-4"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "text-xs font-bold text-rose-300 mb-1"
  }, "Reinicio de Ventas Demo"), /*#__PURE__*/React.createElement("p", {
    className: "text-[11px] text-slate-400 mb-3"
  }, "Limpia las ventas y transacciones de prueba."), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setConfirmModal({
        open: true,
        title: "Reiniciar Ventas Demo",
        message: "¿Deseas borrar las ventas y órdenes de prueba del comercio demo?",
        onConfirm: async () => {
          const res = await fetch("/api/sales/reset-demo", {
            method: "POST"
          });
          const d = await res.json();
          addToast(d.message || d.error, d.ok ? "success" : "error");
          loadCurrentOrder();
          loadSalesHistory();
        }
      });
    },
    className: "px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl text-xs transition"
  }, "Reiniciar Ventas Demo")))), /*#__PURE__*/React.createElement("nav", {
    className: "md:hidden fixed bottom-0 left-0 right-0 z-40 bg-slate-900 border-t border-slate-800 flex justify-around items-center py-1.5 px-2 pb-[max(6px,env(safe-area-inset-bottom))] shadow-2xl"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setActiveTab("pos"),
    className: `flex flex-col items-center gap-0.5 py-1 px-3 rounded-lg ${activeTab === 'pos' ? 'text-indigo-400 font-bold' : 'text-slate-400'}`,
    "aria-label": "Punto de Venta"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-lg"
  }, "\uD83D\uDED2"), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px]"
  }, "POS")), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setActiveTab("sales");
      loadSalesHistory();
    },
    className: `flex flex-col items-center gap-0.5 py-1 px-3 rounded-lg ${activeTab === 'sales' ? 'text-indigo-400 font-bold' : 'text-slate-400'}`,
    "aria-label": "Ventas"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-lg"
  }, "\uD83D\uDCCA"), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px]"
  }, "Ventas")), /*#__PURE__*/React.createElement("button", {
    onClick: () => setActiveTab("products"),
    className: `flex flex-col items-center gap-0.5 py-1 px-3 rounded-lg ${activeTab === 'products' ? 'text-indigo-400 font-bold' : 'text-slate-400'}`,
    "aria-label": "Cat\xE1logo"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-lg"
  }, "\uD83D\uDCE6"), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px]"
  }, "Cat\xE1logo")), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowMobileMore(true),
    className: `flex flex-col items-center gap-0.5 py-1 px-3 rounded-lg ${['tables', 'kds', 'settings'].includes(activeTab) ? 'text-indigo-400 font-bold' : 'text-slate-400'}`,
    "aria-label": "M\xE1s opciones"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-lg"
  }, "\u2630"), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px]"
  }, "M\xE1s"))), showMobileMore && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 md:hidden flex justify-end bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-64 h-full bg-slate-900 border-l border-slate-800 p-4 flex flex-col justify-between safe-top safe-bottom"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between items-center mb-4 pb-2 border-b border-slate-800"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-white text-xs"
  }, "M\xE1s Opciones"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowMobileMore(false),
    className: "text-slate-400 p-1 font-bold"
  }, "\u2715")), /*#__PURE__*/React.createElement("div", {
    className: "space-y-1.5 text-xs"
  }, config?.business_type === "restaurant" && /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setActiveTab("tables");
      setShowMobileMore(false);
    },
    className: "w-full text-left p-2.5 rounded-xl hover:bg-slate-800 text-slate-200 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83C\uDF7D\uFE0F"), /*#__PURE__*/React.createElement("span", null, "Plano de Mesas")), config?.business_type === "restaurant" && /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setActiveTab("kds");
      loadKdsOrders();
      setShowMobileMore(false);
    },
    className: "w-full text-left p-2.5 rounded-xl hover:bg-slate-800 text-slate-200 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDC68\u200D\uD83C\uDF73"), /*#__PURE__*/React.createElement("span", null, "Cocina / KDS")), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setActiveTab("settings");
      setShowMobileMore(false);
    },
    className: "w-full text-left p-2.5 rounded-xl hover:bg-slate-800 text-slate-200 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\u2699\uFE0F"), /*#__PURE__*/React.createElement("span", null, "Configuraci\xF3n")), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      const slug = tenant?.slug || "demo";
      setQrModalUrl(`${window.location.origin}/menu/${slug}`);
      setShowQrModal(true);
      setShowMobileMore(false);
    },
    className: "w-full text-left p-2.5 rounded-xl hover:bg-slate-800 text-amber-300 font-bold flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDCF2"), /*#__PURE__*/React.createElement("span", null, "Men\xFA QR")), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setShowShiftModal(true);
      setShowMobileMore(false);
    },
    className: "w-full text-left p-2.5 rounded-xl hover:bg-slate-800 text-slate-200 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDCB0"), /*#__PURE__*/React.createElement("span", null, "Turno de Caja")), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setShowPinModal(true);
      setShowMobileMore(false);
    },
    className: "w-full text-left p-2.5 rounded-xl hover:bg-slate-800 text-slate-200 flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDD10"), /*#__PURE__*/React.createElement("span", null, "Cambiar PIN")))), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      setShowMobileMore(false);
      handleLogoutTenant();
    },
    className: "w-full py-2.5 bg-rose-600/20 text-rose-300 rounded-xl font-bold text-xs border border-rose-500/30"
  }, "Cerrar Sesi\xF3n"))), mobileCartDrawerOpen && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 md:hidden flex flex-col justify-end bg-black/80 backdrop-blur-sm animate-in fade-in duration-150"
  }, /*#__PURE__*/React.createElement("div", {
    className: "bg-slate-900 border-t border-slate-800 rounded-t-3xl max-h-[85vh] flex flex-col p-4 shadow-2xl"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between pb-3 border-b border-slate-800"
  }, /*#__PURE__*/React.createElement("div", {
    className: "font-bold text-sm text-white flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDED2 Carrito (", cartItems.length, ")"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono text-emerald-400"
  }, "\u20A1", Number(currentOrder?.total || 0).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("button", {
    onClick: () => setMobileCartDrawerOpen(false),
    className: "text-slate-400 font-bold p-1"
  }, "\u2715")), /*#__PURE__*/React.createElement("div", {
    className: "flex-1 overflow-y-auto py-3 space-y-2 max-h-64"
  }, cartItems.map(it => {
    const step = it.barcode && products.find(p => p.id === it.product_id)?.unit === 'kg' ? 0.1 : 1;
    return /*#__PURE__*/React.createElement("div", {
      key: it.id,
      className: "p-2.5 bg-slate-950 rounded-xl border border-slate-800 flex items-center justify-between text-xs"
    }, /*#__PURE__*/React.createElement("div", {
      className: "flex-1 pr-2 min-w-0"
    }, /*#__PURE__*/React.createElement("div", {
      className: "font-bold text-white truncate"
    }, it.product_name), /*#__PURE__*/React.createElement("div", {
      className: "text-[10px] text-slate-400 font-mono"
    }, "\u20A1", Number(it.unit_price).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("div", {
      className: "flex items-center gap-1 shrink-0"
    }, /*#__PURE__*/React.createElement("button", {
      onClick: () => handleUpdateItemQty(it.id, Math.max(0, it.quantity - step)),
      className: "w-11 h-11 bg-slate-800 text-white rounded-lg font-bold text-lg flex items-center justify-center"
    }, "-"), /*#__PURE__*/React.createElement("span", {
      className: "w-8 text-center font-mono font-bold text-white"
    }, Number(it.quantity).toFixed(step < 1 ? 2 : 0)), /*#__PURE__*/React.createElement("button", {
      onClick: () => handleUpdateItemQty(it.id, it.quantity + step),
      className: "w-11 h-11 bg-slate-800 text-white rounded-lg font-bold text-lg flex items-center justify-center"
    }, "+")), /*#__PURE__*/React.createElement("div", {
      className: "pl-2 font-mono font-bold text-emerald-400 shrink-0"
    }, "\u20A1", Number(it.total).toLocaleString("es-CR")));
  })), /*#__PURE__*/React.createElement("div", {
    className: "pt-3 border-t border-slate-800 space-y-2"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between text-sm font-bold text-white"
  }, /*#__PURE__*/React.createElement("span", null, "TOTAL:"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono text-emerald-400"
  }, "\u20A1", Number(currentOrder?.total || 0).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("button", {
    onClick: openCheckout,
    disabled: cartItems.length === 0,
    className: "w-full py-3.5 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm rounded-xl shadow-lg transition"
  }, "PROCESAR PAGO (COBRAR)")))), showCheckoutModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-lg bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl max-h-[90vh] overflow-y-auto"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between pb-3 border-b border-slate-800 mb-4"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-sm text-white"
  }, "Cobro & Facturaci\xF3n"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowCheckoutModal(false),
    className: "text-slate-400 font-bold p-1"
  }, "\u2715")), /*#__PURE__*/React.createElement("div", {
    className: "mb-4"
  }, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 text-xs mb-1"
  }, "Tipo de Comprobante:"), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-3 gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setCheckoutDocType("04"),
    className: `p-2.5 rounded-xl border text-xs font-bold transition ${checkoutDocType === '04' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400'}`
  }, "Tiquete (04)"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setCheckoutDocType("01"),
    className: `p-2.5 rounded-xl border text-xs font-bold transition ${checkoutDocType === '01' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400'}`
  }, "Factura (01)"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setCheckoutDocType("00"),
    className: `p-2.5 rounded-xl border text-xs font-bold transition ${checkoutDocType === '00' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400'}`
  }, "Ticket Interno (00)"))), checkoutDocType === "01" && /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-950 rounded-xl border border-slate-800 mb-4 space-y-2 text-xs"
  }, /*#__PURE__*/React.createElement("div", {
    className: "font-bold text-indigo-400"
  }, "Datos Requeridos para Factura Electr\xF3nica:"), /*#__PURE__*/React.createElement("input", {
    required: true,
    placeholder: "Raz\xF3n Social / Nombre Completo *",
    value: checkoutCustomer.name || "",
    onChange: e => setCheckoutCustomer({
      ...checkoutCustomer,
      name: e.target.value
    }),
    className: "w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-white"
  }), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-2 gap-2"
  }, /*#__PURE__*/React.createElement("select", {
    value: checkoutCustomer.id_type || "01",
    onChange: e => setCheckoutCustomer({
      ...checkoutCustomer,
      id_type: e.target.value
    }),
    className: "bg-slate-900 border border-slate-700 rounded-lg px-2 py-2 text-white"
  }, /*#__PURE__*/React.createElement("option", {
    value: "01"
  }, "C\xE9dula F\xEDsica (9 d\xEDgitos)"), /*#__PURE__*/React.createElement("option", {
    value: "02"
  }, "C\xE9dula Jur\xEDdica (10 d\xEDgitos)"), /*#__PURE__*/React.createElement("option", {
    value: "03"
  }, "DIMEX (11-12 d\xEDgitos)"), /*#__PURE__*/React.createElement("option", {
    value: "04"
  }, "NITE")), /*#__PURE__*/React.createElement("input", {
    required: true,
    placeholder: "N\xFAmero de C\xE9dula *",
    value: checkoutCustomer.id_number || "",
    onChange: e => setCheckoutCustomer({
      ...checkoutCustomer,
      id_number: e.target.value
    }),
    className: "bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono"
  })), /*#__PURE__*/React.createElement("input", {
    required: true,
    type: "email",
    placeholder: "Correo electr\xF3nico para env\xEDo *",
    value: checkoutCustomer.email || "",
    onChange: e => setCheckoutCustomer({
      ...checkoutCustomer,
      email: e.target.value
    }),
    className: "w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-white"
  })), /*#__PURE__*/React.createElement("div", {
    className: "mb-4"
  }, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 text-xs mb-1"
  }, "Medio de Pago:"), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-3 gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setCheckoutPaymentMethod("01"),
    className: `p-2.5 rounded-xl border text-xs font-bold ${checkoutPaymentMethod === '01' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400'}`
  }, "\uD83D\uDCB5 Efectivo"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setCheckoutPaymentMethod("02"),
    className: `p-2.5 rounded-xl border text-xs font-bold ${checkoutPaymentMethod === '02' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400'}`
  }, "\uD83D\uDCB3 Tarjeta"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setCheckoutPaymentMethod("04"),
    className: `p-2.5 rounded-xl border text-xs font-bold ${checkoutPaymentMethod === '04' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400'}`
  }, "\uD83D\uDCF1 SINPE M\xF3vil"))), checkoutPaymentMethod === "01" && /*#__PURE__*/React.createElement("div", {
    className: "mb-4"
  }, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 text-xs mb-1"
  }, "Monto Entregado (\u20A1):"), /*#__PURE__*/React.createElement("input", {
    type: "number",
    value: checkoutAmountPaid,
    onChange: e => setCheckoutAmountPaid(e.target.value),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-3 text-lg font-mono font-bold text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
  }), parseFloat(checkoutAmountPaid) > currentOrder?.total && /*#__PURE__*/React.createElement("div", {
    className: "text-xs text-emerald-400 font-mono mt-1 font-bold"
  }, "Cambio / Vuelto: \u20A1", (parseFloat(checkoutAmountPaid) - currentOrder.total).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between items-center text-sm font-bold text-white py-3 border-t border-slate-800 mb-4"
  }, /*#__PURE__*/React.createElement("span", null, "Total a Cobrar:"), /*#__PURE__*/React.createElement("span", {
    className: "font-mono text-emerald-400 text-lg"
  }, "\u20A1", Number(currentOrder?.total || 0).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setShowCheckoutModal(false),
    className: "flex-1 py-3 bg-slate-800 text-slate-300 font-bold rounded-xl text-xs"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    type: "button",
    disabled: checkoutLoading || checkoutPaymentMethod === '01' && parseFloat(checkoutAmountPaid) < currentOrder?.total || checkoutDocType === '01' && (!checkoutCustomer.name || checkoutCustomer.name === 'Cliente Contado' || !checkoutCustomer.id_number || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(checkoutCustomer.email || "")),
    onClick: handleConfirmCheckout,
    className: "flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-extrabold rounded-xl text-xs shadow-lg transition"
  }, checkoutLoading ? "Procesando..." : "Confirmar Cobro")))), showProductModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex justify-between items-center mb-4 pb-2 border-b border-slate-800"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-sm text-white"
  }, editingProduct ? "Editar Producto" : "Nuevo Producto"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowProductModal(false),
    className: "text-slate-400 font-bold p-1"
  }, "\u2715")), /*#__PURE__*/React.createElement("form", {
    onSubmit: async e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const cabysVal = fd.get("cabys_code")?.trim() || "";
      if (cabysVal && !/^\d{13}$/.test(cabysVal)) {
        addToast("El código CABYS debe tener exactamente 13 dígitos numéricos.", "error");
        return;
      }
      const payload = {
        name: fd.get("name"),
        price: parseFloat(fd.get("price")),
        barcode: fd.get("barcode") || undefined,
        category_id: fd.get("category_id") ? Number(fd.get("category_id")) : null,
        tax_rate: parseFloat(fd.get("tax_rate")),
        cabys_code: cabysVal || null,
        unit: fd.get("unit") || "un",
        stock: parseFloat(fd.get("stock") || 100),
        business_type: config?.business_type || "all"
      };
      const url = editingProduct ? `/api/products/${editingProduct.id}` : "/api/products";
      const method = editingProduct ? "PUT" : "POST";
      try {
        const res = await fetch(url, {
          method,
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload)
        });
        const d = await res.json();
        if (d.ok) {
          addToast(editingProduct ? "Producto actualizado" : "Producto creado", "success");
          loadProducts(config?.business_type);
          setShowProductModal(false);
        } else {
          addToast(d.error || "Error al guardar producto", "error");
        }
      } catch (err) {
        addToast("Error de conexión", "error");
      }
    },
    className: "space-y-3"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Nombre del Producto *:"), /*#__PURE__*/React.createElement("input", {
    required: true,
    name: "name",
    defaultValue: editingProduct?.name || "",
    placeholder: "Ej: Leche Deslactosada 1L",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
  })), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-2 gap-2"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Precio de Venta (\u20A1) *:"), /*#__PURE__*/React.createElement("input", {
    required: true,
    type: "number",
    name: "price",
    defaultValue: editingProduct?.price || "",
    placeholder: "1200",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono"
  })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "C\xF3digo de Barras:"), /*#__PURE__*/React.createElement("input", {
    name: "barcode",
    defaultValue: editingProduct?.barcode || "",
    placeholder: "Auto o manual",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono"
  }))), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-2 gap-2"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "C\xF3digo CABYS (13 d\xEDgitos):"), /*#__PURE__*/React.createElement("input", {
    name: "cabys_code",
    maxLength: "13",
    defaultValue: editingProduct?.cabys_code || (config?.business_type === 'restaurant' ? '6331000000000' : '2111101009900'),
    placeholder: "13 d\xEDgitos",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono"
  })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Tarifa IVA:"), /*#__PURE__*/React.createElement("select", {
    name: "tax_rate",
    defaultValue: editingProduct ? String(editingProduct.tax_rate) : config?.business_type === 'supermarket' ? '1' : '13',
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-white"
  }, /*#__PURE__*/React.createElement("option", {
    value: "13"
  }, "13% General"), /*#__PURE__*/React.createElement("option", {
    value: "4"
  }, "4% Reducida"), /*#__PURE__*/React.createElement("option", {
    value: "2"
  }, "2% Reducida"), /*#__PURE__*/React.createElement("option", {
    value: "1"
  }, "1% Canasta B\xE1sica"), /*#__PURE__*/React.createElement("option", {
    value: "0"
  }, "0% Exento")))), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-3 gap-2"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Categor\xEDa:"), /*#__PURE__*/React.createElement("select", {
    name: "category_id",
    defaultValue: editingProduct?.category_id || "",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-2 text-white"
  }, categories.map(c => /*#__PURE__*/React.createElement("option", {
    key: c.id,
    value: c.id
  }, c.name)))), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Unidad:"), /*#__PURE__*/React.createElement("select", {
    name: "unit",
    defaultValue: editingProduct?.unit || "un",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-2 text-white"
  }, /*#__PURE__*/React.createElement("option", {
    value: "un"
  }, "Unidad"), /*#__PURE__*/React.createElement("option", {
    value: "kg"
  }, "Kilo (kg)"), /*#__PURE__*/React.createElement("option", {
    value: "serv"
  }, "Servicio"))), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Stock:"), /*#__PURE__*/React.createElement("input", {
    type: "number",
    name: "stock",
    defaultValue: editingProduct?.stock || "100",
    className: "w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-2 text-white font-mono"
  }))), /*#__PURE__*/React.createElement("div", {
    className: "pt-2 flex justify-end gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setShowProductModal(false),
    className: "px-4 py-2 text-slate-400"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    type: "submit",
    className: "px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg shadow"
  }, "Guardar"))))), weightModalProduct && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-xs bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-center"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-3xl"
  }, "\u2696\uFE0F"), /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-sm text-white mt-2"
  }, weightModalProduct.name), /*#__PURE__*/React.createElement("p", {
    className: "text-xs text-slate-400 mb-3"
  }, "\u20A1", weightModalProduct.price, " por kilogramo"), /*#__PURE__*/React.createElement("input", {
    type: "number",
    step: "0.05",
    autoFocus: true,
    value: weightInput,
    onChange: e => setWeightInput(e.target.value),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-center font-mono text-xl font-bold text-white mb-4"
  }), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setWeightModalProduct(null),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl text-xs"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: confirmWeightAdd,
    className: "flex-1 py-2 bg-indigo-600 text-white font-bold rounded-xl text-xs"
  }, "Agregar")))), showPinModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between mb-4"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "text-sm font-bold text-white flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDD10"), /*#__PURE__*/React.createElement("span", null, "Cambio R\xE1pido de Cajero")), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowPinModal(false),
    className: "text-slate-400 hover:text-white"
  }, "\u2715")), /*#__PURE__*/React.createElement("p", {
    className: "text-xs text-slate-400 mb-3"
  }, "Selecciona el usuario e ingresa el PIN para identificarte en caja:"), /*#__PURE__*/React.createElement("div", {
    className: "grid grid-cols-3 gap-2 mb-4"
  }, (users.length > 0 ? users : [{
    id: 1,
    username: 'admin',
    name: 'Admin',
    role: 'admin'
  }, {
    id: 2,
    username: 'cajero1',
    name: 'Cajero 1',
    role: 'cashier'
  }, {
    id: 3,
    username: 'mesero1',
    name: 'Mesero 1',
    role: 'waiter'
  }]).map(u => /*#__PURE__*/React.createElement("div", {
    key: u.id,
    onClick: () => setSelectedPinUsername(u.username),
    className: `p-2 rounded-xl text-center cursor-pointer transition border ${selectedPinUsername === u.username ? 'bg-indigo-600/30 border-indigo-500 text-white' : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'}`
  }, /*#__PURE__*/React.createElement("div", {
    className: "font-bold text-xs truncate"
  }, u.name.split(' ')[0]), /*#__PURE__*/React.createElement("div", {
    className: "text-[10px] uppercase opacity-75"
  }, u.role)))), /*#__PURE__*/React.createElement("input", {
    type: "password",
    maxLength: "6",
    autoFocus: true,
    placeholder: "\u2022\u2022\u2022\u2022",
    onKeyDown: e => {
      if (e.key === "Enter" && e.target.value.length >= 4) {
        handlePinSwitch(e.target.value);
      }
    },
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-3 text-center text-2xl font-mono tracking-widest text-white mb-4 focus:outline-none focus:border-indigo-500"
  }), /*#__PURE__*/React.createElement("div", {
    className: "text-center text-[11px] text-slate-500"
  }, "Presiona Enter despu\xE9s de ingresar el PIN"))), showShiftModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between mb-4"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "text-sm font-bold text-white flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "\uD83D\uDCB0"), /*#__PURE__*/React.createElement("span", null, "Control de Turno de Caja")), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowShiftModal(false),
    className: "text-slate-400 hover:text-white"
  }, "\u2715")), shift ? /*#__PURE__*/React.createElement("div", {
    className: "space-y-4 text-xs"
  }, /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-1"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("b", null, "Responsable:"), " ", shift.user_name), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("b", null, "Apertura:"), " ", shift.opened_at), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("b", null, "Monto Inicial:"), " \u20A1", Number(shift.initial_cash).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("form", {
    onSubmit: async e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const res = await fetch(`/api/shifts/${shift.id}/close`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          actual_cash: parseFloat(fd.get("actual_cash")),
          notes: fd.get("notes")
        })
      });
      const d = await res.json();
      if (d.ok) {
        playSound("success");
        setShift(null);
        setShowShiftModal(false);
        addToast(`Turno cerrado. Diferencia de arqueo: ₡${d.shift.difference}`, "success");
      } else {
        addToast(d.error, "error");
      }
    },
    className: "space-y-3"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Monto en Efectivo Contado en Gaveta (\u20A1):"), /*#__PURE__*/React.createElement("input", {
    required: true,
    type: "number",
    name: "actual_cash",
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono",
    placeholder: "50000"
  })), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Observaciones / Arqueo:"), /*#__PURE__*/React.createElement("textarea", {
    name: "notes",
    rows: "2",
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white",
    placeholder: "Comentarios de entrega de turno..."
  })), /*#__PURE__*/React.createElement("button", {
    type: "submit",
    className: "w-full py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl shadow"
  }, "Cerrar Turno de Caja"))) : /*#__PURE__*/React.createElement("form", {
    onSubmit: async e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const res = await fetch("/api/shifts/open", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          initial_cash: parseFloat(fd.get("initial_cash") || 0)
        })
      });
      const d = await res.json();
      if (d.ok) {
        playSound("success");
        setShift(d.shift);
        setShowShiftModal(false);
        addToast("Turno de caja abierto correctamente", "success");
      } else {
        addToast(d.error, "error");
      }
    },
    className: "space-y-3 text-xs"
  }, /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Monto Inicial de Apertura (\u20A1):"), /*#__PURE__*/React.createElement("input", {
    required: true,
    type: "number",
    name: "initial_cash",
    defaultValue: "25000",
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-white font-mono"
  })), /*#__PURE__*/React.createElement("button", {
    type: "submit",
    className: "w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl shadow"
  }, "Abrir Turno de Caja")))), showAiDrawer && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-y-0 right-0 w-full sm:w-96 z-50 bg-slate-900 border-l border-slate-800 shadow-2xl flex flex-col"
  }, /*#__PURE__*/React.createElement("div", {
    className: "p-3 border-b border-slate-800 flex items-center justify-between bg-slate-950"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-lg"
  }, "\u2728"), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-xs text-white"
  }, "Copiloto IA de Punto de Venta"), /*#__PURE__*/React.createElement("p", {
    className: "text-[10px] text-slate-400"
  }, "Control por Voz y Texto"))), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowAiDrawer(false),
    className: "text-slate-400 hover:text-white p-1"
  }, "\u2715")), /*#__PURE__*/React.createElement("div", {
    className: "p-2.5 bg-slate-950/60 border-b border-slate-800 flex items-center gap-1.5 overflow-x-auto no-scrollbar"
  }, ["Agrega 2 cocacolas de 2.5L", "Pon 1 pizza margarita", "Aplica 10% de descuento", "Consultar stock de leche"].map((chip, idx) => /*#__PURE__*/React.createElement("button", {
    key: idx,
    onClick: () => handleSendAiPrompt(chip),
    className: "px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-full text-[11px] whitespace-nowrap shrink-0 border border-slate-700 transition"
  }, chip))), /*#__PURE__*/React.createElement("div", {
    className: "flex-1 p-3 overflow-y-auto space-y-3"
  }, aiMessages.map((m, idx) => /*#__PURE__*/React.createElement("div", {
    key: idx,
    className: `flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`
  }, /*#__PURE__*/React.createElement("div", {
    className: `p-3 rounded-2xl text-xs max-w-[85%] ${m.role === 'user' ? 'bg-indigo-600 text-white' : 'bg-slate-950 border border-slate-800 text-slate-200'}`
  }, m.text))), aiLoading && /*#__PURE__*/React.createElement("div", {
    className: "text-xs text-indigo-400 animate-pulse"
  }, "Pensando...")), /*#__PURE__*/React.createElement("div", {
    className: "p-3 border-t border-slate-800 bg-slate-950"
  }, /*#__PURE__*/React.createElement("form", {
    onSubmit: e => {
      e.preventDefault();
      handleSendAiPrompt();
    },
    className: "flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: toggleSpeechRecognition,
    className: `w-9 h-9 rounded-xl flex items-center justify-center text-xs font-bold shrink-0 transition ${isListening ? 'bg-rose-600 text-white animate-pulse' : 'bg-slate-800 text-slate-300'}`,
    title: "Dictar por voz"
  }, "\uD83C\uDFA4"), /*#__PURE__*/React.createElement("input", {
    type: "text",
    value: aiPrompt,
    onChange: e => setAiPrompt(e.target.value),
    placeholder: "Escribe un comando...",
    className: "flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
  }), /*#__PURE__*/React.createElement("button", {
    type: "submit",
    disabled: aiLoading || !aiPrompt.trim(),
    className: "w-9 h-9 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-xl flex items-center justify-center text-xs font-bold shrink-0"
  }, "\u27A4")))), showReceiptModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-2xl flex flex-col h-[85vh]"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between pb-3 border-b border-slate-800 mb-2"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-xs text-white"
  }, "Comprobante de Venta"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowReceiptModal(false),
    className: "text-slate-400 font-bold p-1"
  }, "\u2715")), /*#__PURE__*/React.createElement("div", {
    className: "flex-1 bg-white rounded-xl overflow-hidden"
  }, /*#__PURE__*/React.createElement("iframe", {
    srcdoc: receiptHtmlContent,
    title: "Comprobante",
    className: "w-full h-full border-none"
  })), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowReceiptModal(false),
    className: "mt-3 w-full py-2.5 bg-slate-800 text-white font-bold rounded-xl text-xs"
  }, "Cerrar"))), showScannerModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/90 backdrop-blur-md animate-in fade-in duration-150"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-lg bg-slate-900 border border-indigo-500/40 rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
  }, /*#__PURE__*/React.createElement("div", {
    className: "p-4 bg-slate-950/80 border-b border-slate-800 flex items-center justify-between"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2.5"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-8 h-8 rounded-xl bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 flex items-center justify-center text-lg animate-pulse"
  }, "\uD83D\uDCF7"), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-sm text-white flex items-center gap-1.5"
  }, /*#__PURE__*/React.createElement("span", null, "Esc\xE1ner de Supermercado"), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px] bg-emerald-500/20 text-emerald-300 font-bold px-1.5 py-0.5 rounded-full"
  }, "QR & Barras")), /*#__PURE__*/React.createElement("div", {
    className: "text-[11px] text-slate-400 font-mono flex items-center gap-2"
  }, /*#__PURE__*/React.createElement("span", null, "Orden actual:"), /*#__PURE__*/React.createElement("span", {
    className: "text-emerald-400 font-bold"
  }, "\u20A1", (currentOrder?.total || 0).toLocaleString("es-CR")), /*#__PURE__*/React.createElement("span", {
    className: "text-slate-500"
  }, "\u2022"), /*#__PURE__*/React.createElement("span", null, cartItems.reduce((acc, it) => acc + it.quantity, 0), " art\xEDculos")))), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setShowScannerModal(false),
    className: "px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold rounded-xl transition flex items-center gap-1 active:scale-95"
  }, /*#__PURE__*/React.createElement("span", null, "\u2713 Listo"))), /*#__PURE__*/React.createElement("div", {
    className: "relative bg-black flex items-center justify-center overflow-hidden min-h-[300px] sm:min-h-[340px]"
  }, /*#__PURE__*/React.createElement("div", {
    id: "supermarket-scanner-view",
    className: "w-full h-full max-w-md"
  }), /*#__PURE__*/React.createElement("div", {
    className: "absolute inset-0 pointer-events-none flex items-center justify-center p-6"
  }, /*#__PURE__*/React.createElement("div", {
    className: `w-64 h-64 border-2 rounded-2xl relative transition-all duration-200 ${scanFlash ? 'border-emerald-400 shadow-[0_0_30px_rgba(52,211,153,0.8)]' : 'border-indigo-500/70'}`
  }, /*#__PURE__*/React.createElement("div", {
    className: "absolute -top-1 -left-1 w-6 h-6 border-t-4 border-l-4 border-emerald-400 rounded-tl-lg"
  }), /*#__PURE__*/React.createElement("div", {
    className: "absolute -top-1 -right-1 w-6 h-6 border-t-4 border-r-4 border-emerald-400 rounded-tr-lg"
  }), /*#__PURE__*/React.createElement("div", {
    className: "absolute -bottom-1 -left-1 w-6 h-6 border-b-4 border-l-4 border-emerald-400 rounded-bl-lg"
  }), /*#__PURE__*/React.createElement("div", {
    className: "absolute -bottom-1 -right-1 w-6 h-6 border-b-4 border-r-4 border-emerald-400 rounded-br-lg"
  }), /*#__PURE__*/React.createElement("div", {
    className: "absolute inset-x-2 h-0.5 bg-gradient-to-r from-transparent via-emerald-400 to-transparent shadow-[0_0_8px_#10b981] animate-pulse",
    style: {
      animation: 'scanLaser 2s infinite ease-in-out'
    }
  }))), /*#__PURE__*/React.createElement("div", {
    className: "absolute top-3 inset-x-0 flex justify-center pointer-events-none"
  }, /*#__PURE__*/React.createElement("span", {
    className: "bg-slate-900/80 backdrop-blur-sm text-slate-200 text-[11px] font-medium px-3 py-1 rounded-full border border-slate-700/60 shadow"
  }, "Apunta la c\xE1mara al c\xF3digo QR o de barras del producto"))), lastScannedItem && /*#__PURE__*/React.createElement("div", {
    className: "bg-emerald-950/80 border-t border-b border-emerald-500/40 px-4 py-2 flex items-center justify-between text-xs text-emerald-100 animate-in slide-in-from-top-2"
  }, /*#__PURE__*/React.createElement("div", {
    className: "flex items-center gap-2 min-w-0"
  }, /*#__PURE__*/React.createElement("span", {
    className: "text-base text-emerald-400"
  }, "\u2713"), /*#__PURE__*/React.createElement("div", {
    className: "truncate"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-white truncate block"
  }, lastScannedItem.name), /*#__PURE__*/React.createElement("span", {
    className: "text-[10px] text-emerald-300 font-mono"
  }, lastScannedItem.qty, "x \u2022 \u20A1", lastScannedItem.price.toLocaleString("es-CR"), " c/u"))), /*#__PURE__*/React.createElement("span", {
    className: "font-mono font-black text-emerald-400 text-sm shrink-0 ml-2"
  }, "+\u20A1", (lastScannedItem.price * lastScannedItem.qty).toLocaleString("es-CR"))), /*#__PURE__*/React.createElement("div", {
    className: "p-3 bg-slate-950 border-t border-slate-800 space-y-2"
  }, /*#__PURE__*/React.createElement("form", {
    onSubmit: e => {
      e.preventDefault();
      const input = e.target.manualCode;
      if (input && input.value.trim()) {
        handleBarcodeScanned(input.value.trim());
        input.value = "";
      }
    },
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("input", {
    name: "manualCode",
    placeholder: "O escribe/pega el c\xF3digo o URL del QR...",
    className: "flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 font-mono focus:outline-none focus:border-indigo-500"
  }), /*#__PURE__*/React.createElement("button", {
    type: "submit",
    className: "px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-xl text-xs shadow transition active:scale-95"
  }, "Agregar")), /*#__PURE__*/React.createElement("div", {
    className: "flex items-center justify-between text-[11px] text-slate-400 pt-1"
  }, /*#__PURE__*/React.createElement("span", {
    className: "flex items-center gap-1.5"
  }, /*#__PURE__*/React.createElement("span", {
    className: "w-2 h-2 rounded-full bg-emerald-400 animate-ping"
  }), /*#__PURE__*/React.createElement("span", null, "Modo Continuo de Supermercado activo")), /*#__PURE__*/React.createElement("button", {
    type: "button",
    onClick: () => setShowScannerModal(false),
    className: "text-indigo-400 hover:text-indigo-300 font-semibold"
  }, "Cerrar esc\xE1ner"))))), showQrModal && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl flex flex-col items-center text-center"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full flex items-center justify-between mb-3"
  }, /*#__PURE__*/React.createElement("span", {
    className: "font-bold text-xs text-white"
  }, "C\xF3digo QR del Men\xFA Digital"), /*#__PURE__*/React.createElement("button", {
    onClick: () => setShowQrModal(false),
    className: "text-slate-400 font-bold p-1"
  }, "\u2715")), /*#__PURE__*/React.createElement("div", {
    className: "bg-white p-3 rounded-2xl shadow-xl mb-3"
  }, /*#__PURE__*/React.createElement("img", {
    src: `/api/public/qr?text=${encodeURIComponent(qrModalUrl)}`,
    alt: "QR Men\xFA Digital",
    className: "w-48 h-48 block mx-auto"
  })), /*#__PURE__*/React.createElement("div", {
    className: "w-full bg-slate-950 border border-slate-800 rounded-xl p-2 text-xs font-mono text-slate-300 break-all mb-3 text-left"
  }, qrModalUrl), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      navigator.clipboard.writeText(qrModalUrl);
      addToast("Enlace copiado al portapapeles", "success");
    },
    className: "w-full py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs"
  }, "\uD83D\uDCCB Copiar Enlace"))), discountModalOpen && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-xs bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-white mb-2"
  }, "Aplicar Descuento"), /*#__PURE__*/React.createElement("p", {
    className: "text-slate-400 mb-3"
  }, user?.role === "cashier" ? "Cajeros: Máximo 10% permitido." : "Admin: Hasta 100%."), /*#__PURE__*/React.createElement("input", {
    type: "number",
    min: "0",
    max: user?.role === "cashier" ? "10" : "100",
    value: discountInput,
    onChange: e => setDiscountInput(e.target.value),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono text-lg font-bold mb-3"
  }), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setDiscountModalOpen(false),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl font-bold"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: confirmDiscount,
    className: "flex-1 py-2 bg-indigo-600 text-white rounded-xl font-bold"
  }, "Aplicar")))), customerModalOpen && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs space-y-3"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-white text-sm"
  }, "Asignar Cliente a la Orden"), /*#__PURE__*/React.createElement("input", {
    placeholder: "Nombre del Cliente",
    value: customerForm.name,
    onChange: e => setCustomerForm({
      ...customerForm,
      name: e.target.value
    }),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
  }), /*#__PURE__*/React.createElement("input", {
    placeholder: "C\xE9dula / C\xE9dula Jur\xEDdica / DIMEX",
    value: customerForm.id_number,
    onChange: e => setCustomerForm({
      ...customerForm,
      id_number: e.target.value
    }),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono"
  }), /*#__PURE__*/React.createElement("input", {
    type: "email",
    placeholder: "Correo electr\xF3nico",
    value: customerForm.email,
    onChange: e => setCustomerForm({
      ...customerForm,
      email: e.target.value
    }),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
  }), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2 pt-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setCustomerModalOpen(false),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl font-bold"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: confirmCustomer,
    className: "flex-1 py-2 bg-indigo-600 text-white rounded-xl font-bold"
  }, "Guardar")))), priceModal.open && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-xs bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-white mb-2"
  }, "Nuevo Precio para ", priceModal.product?.name), /*#__PURE__*/React.createElement("input", {
    type: "number",
    value: priceModal.value,
    onChange: e => setPriceModal({
      ...priceModal,
      value: e.target.value
    }),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono text-lg font-bold mb-3"
  }), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setPriceModal({
      open: false,
      product: null,
      value: ""
    }),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl font-bold"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: async () => {
      const np = parseFloat(priceModal.value);
      if (np < 0) return addToast("Precio no válido", "error");
      const res = await fetch(`/api/products/${priceModal.product.id}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          price: np
        })
      });
      if (res.ok) {
        addToast("Precio actualizado", "success");
        loadProducts(config?.business_type);
        setPriceModal({
          open: false,
          product: null,
          value: ""
        });
      }
    },
    className: "flex-1 py-2 bg-indigo-600 text-white rounded-xl font-bold"
  }, "Guardar")))), stockModal.open && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-xs bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-white mb-2"
  }, "Ajustar Stock de ", stockModal.product?.name), /*#__PURE__*/React.createElement("input", {
    type: "number",
    value: stockModal.value,
    onChange: e => setStockModal({
      ...stockModal,
      value: e.target.value
    }),
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono text-lg font-bold mb-3"
  }), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setStockModal({
      open: false,
      product: null,
      value: ""
    }),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl font-bold"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: async () => {
      const ns = parseFloat(stockModal.value);
      const res = await fetch(`/api/products/${stockModal.product.id}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          stock: ns
        })
      });
      if (res.ok) {
        addToast("Stock actualizado", "success");
        loadProducts(config?.business_type);
        setStockModal({
          open: false,
          product: null,
          value: ""
        });
      }
    },
    className: "flex-1 py-2 bg-indigo-600 text-white rounded-xl font-bold"
  }, "Guardar")))), confirmModal.open && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-white text-sm mb-2"
  }, confirmModal.title), /*#__PURE__*/React.createElement("p", {
    className: "text-slate-300 mb-4"
  }, confirmModal.message), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setConfirmModal({
      open: false,
      title: "",
      message: "",
      onConfirm: null
    }),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl font-bold"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: () => {
      if (confirmModal.onConfirm) confirmModal.onConfirm();
      setConfirmModal({
        open: false,
        title: "",
        message: "",
        onConfirm: null
      });
    },
    className: "flex-1 py-2 bg-indigo-600 text-white rounded-xl font-bold"
  }, "Confirmar")))), voidSaleModal.open && /*#__PURE__*/React.createElement("div", {
    className: "fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
  }, /*#__PURE__*/React.createElement("div", {
    className: "w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl text-xs space-y-3"
  }, /*#__PURE__*/React.createElement("h3", {
    className: "font-bold text-rose-300 text-sm"
  }, "Anular Venta / Nota de Cr\xE9dito 03"), /*#__PURE__*/React.createElement("p", {
    className: "text-slate-400"
  }, "Consecutivo: ", /*#__PURE__*/React.createElement("b", null, voidSaleModal.sale?.consecutive), " por \u20A1", Number(voidSaleModal.sale?.total || 0).toLocaleString("es-CR"), ". Esta acci\xF3n devuelve el stock de los productos."), /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("label", {
    className: "block text-slate-400 mb-1"
  }, "Motivo de la anulaci\xF3n:"), /*#__PURE__*/React.createElement("input", {
    value: voidSaleModal.reason,
    onChange: e => setVoidSaleModal({
      ...voidSaleModal,
      reason: e.target.value
    }),
    placeholder: "Ej: Devoluci\xF3n del cliente...",
    className: "w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white"
  })), /*#__PURE__*/React.createElement("div", {
    className: "flex gap-2 pt-2"
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => setVoidSaleModal({
      open: false,
      sale: null,
      reason: ""
    }),
    className: "flex-1 py-2 bg-slate-800 text-slate-300 rounded-xl font-bold"
  }, "Cancelar"), /*#__PURE__*/React.createElement("button", {
    onClick: confirmVoidSale,
    className: "flex-1 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-bold"
  }, "Confirmar Anulaci\xF3n")))));
}

// ----------------------------------------------------
// MOUNT APPLICATION WITH ERROR BOUNDARY
// ----------------------------------------------------
const rootElement = document.getElementById("root");
if (rootElement) {
  const root = ReactDOM.createRoot(rootElement);
  root.render( /*#__PURE__*/React.createElement(ErrorBoundary, null, /*#__PURE__*/React.createElement(App, null)));
}