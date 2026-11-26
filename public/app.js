const { useState, useEffect, useRef, useMemo } = React;

// Transparent Fetch interceptor for Multi-Tenant Auth
const originalFetch = window.fetch;
window.fetch = function(url, options = {}) {
  const token = localStorage.getItem("auraflow_pos_token");
  if (token && typeof url === "string" && url.startsWith("/api/")) {
    options = options || {};
    options.headers = {
      ...options.headers,
      "Authorization": `Bearer ${token}`
    };
  }
  return originalFetch(url, options);
};

// Simple Web Audio Sound Effects (Zero external file dependencies)
const playSound = (type = "beep") => {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (type === "beep") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.1);
      osc.start();
      osc.stop(ctx.currentTime + 0.1);
    } else if (type === "success") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(523.25, ctx.currentTime);
      osc.frequency.setValueAtTime(659.25, ctx.currentTime + 0.08);
      osc.frequency.setValueAtTime(783.99, ctx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.35);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    } else if (type === "error") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(220, ctx.currentTime);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.25);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    }
  } catch (e) {
    // AudioContext not allowed or muted
  }
};

function App() {
  // Navigation & Core State
  const [activeTab, setActiveTab] = useState("pos"); // pos, tables, kds, products, sales, settings
  const [mobilePosTab, setMobilePosTab] = useState("catalog"); // 'catalog' | 'cart' (for mobile phones)
  const [showMobileNav, setShowMobileNav] = useState(false); // mobile navigation drawer
  const [config, setConfig] = useState(null);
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

  // Modals & Panels
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [showShiftModal, setShowShiftModal] = useState(false);
  const [showAiDrawer, setShowAiDrawer] = useState(false);
  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [receiptSaleId, setReceiptSaleId] = useState(null);
  const [receiptHtmlUrl, setReceiptHtmlUrl] = useState("");
  const [showProductModal, setShowProductModal] = useState(false);
  const [weightModalProduct, setWeightModalProduct] = useState(null);
  const [weightInput, setWeightInput] = useState("1.00");
  const [showScannerModal, setShowScannerModal] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrModalUrl, setQrModalUrl] = useState("");
  const [kdsOrders, setKdsOrders] = useState([]);
  const videoRef = useRef(null);
  const scannerStreamRef = useRef(null);

  // Checkout form state
  const [checkoutDocType, setCheckoutDocType] = useState("04"); // 04 Tiquete, 01 Factura, 00 Interno
  const [checkoutPaymentMethod, setCheckoutPaymentMethod] = useState("01"); // 01 Efectivo, 02 Tarjeta, 04 SINPE
  const [checkoutAmountPaid, setCheckoutAmountPaid] = useState("");
  const [checkoutCustomer, setCheckoutCustomer] = useState({ name: "Cliente Contado", id_number: "", email: "", id_type: "01" });
  const [checkoutLoading, setCheckoutLoading] = useState(false);

  // AI Assistant State
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiMessages, setAiMessages] = useState([
    { role: "assistant", text: "¡Hola! Soy Aura POS AI. Puedo agregar productos por nombre o código, aplicar descuentos, cambiar mesas, cobrar la orden o responder dudas del inventario." }
  ]);
  const [isListening, setIsListening] = useState(false);

  // Sales & History State
  const [salesHistory, setSalesHistory] = useState([]);
  const [dashboardStats, setDashboardStats] = useState(null);

  // Barcode search input ref
  const searchInputRef = useRef(null);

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

  // Reload products & tables when business type changes
  useEffect(() => {
    if (config?.business_type && isAuthenticated) {
      loadProducts(config.business_type);
      loadTables();
    }
  }, [config?.business_type, isAuthenticated]);

  // Load active order once user is ready
  useEffect(() => {
    if (user && isAuthenticated) {
      loadCurrentOrder();
      loadShift();
    }
  }, [user, selectedTable, isAuthenticated]);

  // Keyboard shortcut listener (F12 to checkout, Esc to close modals)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (!isAuthenticated) return;
      if (e.key === "F12") {
        e.preventDefault();
        if (cartItems.length > 0) openCheckout();
      } else if (e.key === "F2") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cartItems, isAuthenticated]);

  // API Call Helpers
  const loadConfig = async () => {
    try {
      const res = await fetch("/api/config");
      const data = await res.json();
      setConfig(data.config);
    } catch (e) {
      console.error(e);
    }
  };

  const submitLogin = async (e) => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    const fd = new FormData(e.target);
    try {
      const res = await fetch("/api/auth/login-tenant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: fd.get("email"), password: fd.get("password") })
      });
      const data = await res.json();
      if (data.ok) {
        localStorage.setItem("auraflow_pos_token", data.token);
        setTenant(data.tenant);
        setUser(data.user);
        setIsAuthenticated(true);
        playSound("success");
        await loadConfig();
        await loadCategories();
        await loadProducts(data.tenant.business_type);
        await loadTables();
        await checkHacienda();
      } else {
        setAuthError(data.error || "Credenciales incorrectas");
        playSound("error");
      }
    } catch (err) {
      setAuthError("Error de conexión al servidor");
    } finally {
      setAuthLoading(false);
    }
  };

  const submitRegister = async (e) => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    const fd = new FormData(e.target);
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_name: fd.get("business_name"),
          business_type: fd.get("business_type"),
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
        playSound("success");
        await loadConfig();
        await loadCategories();
        await loadProducts(data.tenant.business_type);
        await loadTables();
        await checkHacienda();
      } else {
        setAuthError(data.error || "Error al registrar el negocio");
        playSound("error");
      }
    } catch (err) {
      setAuthError("Error de conexión al servidor");
    } finally {
      setAuthLoading(false);
    }
  };

  const enterDemoMode = async () => {
    setAuthError("");
    setAuthLoading(true);
    try {
      const res = await fetch("/api/auth/login-tenant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "demo@auraflowtech.lat", password: "demo1234" })
      });
      const data = await res.json();
      if (data.ok) {
        localStorage.setItem("auraflow_pos_token", data.token);
        setTenant(data.tenant);
        setUser(data.user);
        setIsAuthenticated(true);
        playSound("success");
        await loadConfig();
        await loadCategories();
        await loadProducts(data.tenant.business_type);
        await loadTables();
        await checkHacienda();
      }
    } catch (e) {
      console.error(e);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogoutTenant = () => {
    localStorage.removeItem("auraflow_pos_token");
    setIsAuthenticated(false);
    setTenant(null);
    setUser(null);
    setConfig(null);
    setCartItems([]);
  };

  const loadShift = async () => {
    try {
      const res = await fetch("/api/shifts/current");
      const data = await res.json();
      setShift(data.shift);
    } catch (e) {
      console.error(e);
    }
  };

  const loadCategories = async () => {
    try {
      const res = await fetch("/api/categories");
      const data = await res.json();
      setCategories(data.categories || []);
    } catch (e) {
      console.error(e);
    }
  };

  const loadProducts = async (bType = null) => {
    try {
      const params = new URLSearchParams();
      if (bType) params.append("business_type", bType);
      const res = await fetch(`/api/products?${params.toString()}`);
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

  const checkHacienda = async () => {
    try {
      const res = await fetch("/api/hacienda/status");
      const data = await res.json();
      setHaciendaOnline(data.online);
    } catch (e) {
      setHaciendaOnline(false);
    }
  };

  const loadCurrentOrder = async () => {
    try {
      const params = new URLSearchParams();
      if (selectedTable) params.append("table_id", selectedTable.id);
      const res = await fetch(`/api/orders/current?${params.toString()}`);
      const data = await res.json();
      setCurrentOrder(data.order);
      setCartItems(data.items || []);
    } catch (e) {
      console.error(e);
    }
  };

  const loadSalesHistory = async () => {
    try {
      const res = await fetch("/api/sales?limit=40");
      const data = await res.json();
      setSalesHistory(data.sales || []);

      const stRes = await fetch("/api/dashboard/stats");
      const stData = await stRes.json();
      setDashboardStats(stData);
    } catch (e) {
      console.error(e);
    }
  };

  // Kitchen Display (KDS) Helpers
  const loadKdsOrders = async () => {
    try {
      const res = await fetch("/api/kds/orders");
      const data = await res.json();
      if (data.ok) setKdsOrders(data.orders || []);
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    if (activeTab === "kds") {
      loadKdsOrders();
      const interval = setInterval(loadKdsOrders, 4000);
      return () => clearInterval(interval);
    }
  }, [activeTab]);

  const updateKdsItemStatus = async (itemId, newStatus) => {
    try {
      await fetch(`/api/kds/items/${itemId}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus })
      });
      playSound("beep");
      loadKdsOrders();
    } catch (e) {
      console.error(e);
    }
  };

  const markOrderDoneKds = async (orderId) => {
    try {
      await fetch(`/api/kds/orders/${orderId}/done`, { method: "POST" });
      playSound("success");
      loadKdsOrders();
    } catch (e) {
      console.error(e);
    }
  };

  // Camera Barcode Scanner
  const startCameraScanner = async () => {
    setShowScannerModal(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } }
      });
      scannerStreamRef.current = stream;
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play();
        }
      }, 100);

      if ("BarcodeDetector" in window) {
        const detector = new window.BarcodeDetector({
          formats: ["qr_code", "ean_13", "ean_8", "code_128", "code_39", "upc_a", "upc_e"]
        });

        const scanLoop = async () => {
          if (!scannerStreamRef.current || !videoRef.current) return;
          try {
            if (videoRef.current.readyState === videoRef.current.HAVE_ENOUGH_DATA) {
              const barcodes = await detector.detect(videoRef.current);
              if (barcodes.length > 0) {
                const detectedCode = barcodes[0].rawValue;
                handleBarcodeScanned(detectedCode);
                stopCameraScanner();
                return;
              }
            }
          } catch (err) {}
          if (scannerStreamRef.current) {
            requestAnimationFrame(scanLoop);
          }
        };
        requestAnimationFrame(scanLoop);
      }
    } catch (err) {
      console.error("Camera error:", err);
      alert("No se pudo iniciar la cámara. Asegúrate de otorgar permisos.");
      setShowScannerModal(false);
    }
  };

  const stopCameraScanner = () => {
    if (scannerStreamRef.current) {
      scannerStreamRef.current.getTracks().forEach(t => t.stop());
      scannerStreamRef.current = null;
    }
    setShowScannerModal(false);
  };

  const handleBarcodeScanned = (code) => {
    const prod = products.find(p => p.barcode === code || p.sku === code);
    if (prod) {
      playSound("beep");
      handleAddToCart(prod);
    } else {
      playSound("error");
      alert(`Código detectado: ${code}\nNo está registrado en tu catálogo.`);
    }
  };

  // Digital Menu QR Modal
  const openQrMenuModal = async () => {
    const slug = tenant?.slug || "demo";
    const fullUrl = `${window.location.origin}/menu/${slug}`;
    setQrModalUrl(fullUrl);
    setShowQrModal(true);
  };

  // Add product to cart
  const handleAddToCart = async (product, qty = 1, notes = "") => {
    if (product.unit === "kg" && !weightModalProduct) {
      setWeightModalProduct(product);
      setWeightInput("1.00");
      return;
    }

    try {
      const res = await fetch("/api/orders/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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
      }
    } catch (e) {
      playSound("error");
      console.error(e);
    }
  };

  // Confirm weight scale item
  const confirmWeightAdd = () => {
    if (!weightModalProduct) return;
    const qty = parseFloat(weightInput) || 1;
    handleAddToCart(weightModalProduct, qty);
    setWeightModalProduct(null);
  };

  // Update item quantity
  const handleUpdateItemQty = async (itemId, newQty) => {
    try {
      const res = await fetch(`/api/orders/items/${itemId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: newQty })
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

  // Remove item from cart
  const handleRemoveItem = async (itemId) => {
    try {
      const res = await fetch(`/api/orders/items/${itemId}`, { method: "DELETE" });
      const data = await res.json();
      if (data.ok) {
        setCurrentOrder(data.order);
        setCartItems(data.items);
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Clear cart
  const handleClearOrder = async () => {
    if (!currentOrder || cartItems.length === 0) return;
    if (!confirm("¿Deseas vaciar todos los productos de la orden actual?")) return;

    try {
      const res = await fetch("/api/orders/clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: currentOrder.id })
      });
      const data = await res.json();
      if (data.ok) {
        setCurrentOrder(data.order);
        setCartItems([]);
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Apply discount
  const handleApplyDiscount = async () => {
    const input = prompt("Ingresa el porcentaje de descuento a aplicar (0 a 100):", currentOrder?.discount || "10");
    if (input === null) return;
    const pct = parseFloat(input) || 0;

    try {
      const res = await fetch("/api/orders/discount", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: currentOrder?.id, percent: pct })
      });
      const data = await res.json();
      if (data.ok) {
        setCurrentOrder(data.order);
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Switch business mode
  const handleSwitchBusinessType = async (newType) => {
    try {
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ business_type: newType })
      });
      const data = await res.json();
      if (data.ok) {
        setConfig(data.config);
        loadProducts(newType);
        setSelectedCategory("all");
        playSound("success");
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Open Checkout
  const openCheckout = () => {
    if (cartItems.length === 0) return;
    setCheckoutAmountPaid(currentOrder?.total?.toString() || "");
    setShowCheckoutModal(true);
  };

  // Execute Checkout
  const handleConfirmCheckout = async () => {
    setCheckoutLoading(true);
    try {
      const res = await fetch("/api/orders/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          order_id: currentOrder.id,
          doc_type: checkoutDocType,
          payment_method: checkoutPaymentMethod,
          amount_paid: parseFloat(checkoutAmountPaid) || currentOrder.total,
          customer: checkoutCustomer
        })
      });

      const data = await res.json();
      if (data.ok) {
        playSound("success");
        setShowCheckoutModal(false);
        setReceiptSaleId(data.sale.id);
        setReceiptHtmlUrl(`/api/sales/${data.sale.id}/receipt-html`);
        setShowReceiptModal(true);

        // Reset order
        loadCurrentOrder();
        loadTables();
      } else {
        alert(data.error || "Error al procesar el pago");
      }
    } catch (e) {
      console.error(e);
      alert("Error de conexión durante el cobro.");
    } finally {
      setCheckoutLoading(false);
    }
  };

  // Quick PIN Switch
  const handlePinSwitch = async (pin) => {
    try {
      const res = await fetch("/api/auth/pin-switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin })
      });
      const data = await res.json();
      if (data.ok) {
        setUser(data.user);
        setShowPinModal(false);
        playSound("success");
      } else {
        playSound("error");
        alert(data.error || "PIN inválido");
      }
    } catch (e) {
      console.error(e);
    }
  };

  // AI Prompt Send
  const handleSendAiPrompt = async (textToSend = null) => {
    const prompt = textToSend || aiPrompt;
    if (!prompt.trim()) return;

    const userMsg = { role: "user", text: prompt };
    setAiMessages(prev => [...prev, userMsg]);
    setAiPrompt("");
    setAiLoading(true);

    try {
      const res = await fetch("/api/ai/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt,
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
        setAiMessages(prev => [...prev, { role: "assistant", text: "Hubo un error al procesar el comando: " + data.error }]);
      }
    } catch (e) {
      setAiMessages(prev => [...prev, { role: "assistant", text: "Error de red al consultar el asistente IA." }]);
    } finally {
      setAiLoading(false);
    }
  };

  // Speech Recognition (Voice)
  const toggleSpeechRecognition = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      alert("Tu navegador no soporta reconocimiento de voz nativo. Puedes escribir el comando directamente.");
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
    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      setAiPrompt(transcript);
      handleSendAiPrompt(transcript);
    };

    recognition.start();
  };

  // Filtered products
  const filteredProducts = useMemo(() => {
    return products.filter(p => {
      const matchCat = selectedCategory === "all" || p.category_id === Number(selectedCategory);
      const matchSearch = !searchQuery ||
        p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (p.barcode && p.barcode.includes(searchQuery)) ||
        (p.sku && p.sku.toLowerCase().includes(searchQuery.toLowerCase()));
      return matchCat && matchSearch;
    });
  }, [products, selectedCategory, searchQuery]);

  // Handle Barcode Scan / Enter on search input
  const handleSearchKeyDown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const query = searchQuery.trim();
      if (!query) return;

      // Try exact barcode match first
      const exactMatch = products.find(p => p.barcode === query || p.sku === query);
      if (exactMatch) {
        handleAddToCart(exactMatch);
        setSearchQuery("");
      } else if (filteredProducts.length === 1) {
        handleAddToCart(filteredProducts[0]);
        setSearchQuery("");
      }
    }
  };

  if (!isAuthenticated && !authChecking) {
    return (
      <div className="min-h-[100dvh] bg-slate-950 text-slate-100 flex flex-col justify-center items-center p-4 safe-top safe-bottom safe-left safe-right relative overflow-y-auto">
        {/* Glow decorative effects */}
        <div className="absolute -top-32 -left-32 w-80 h-80 bg-indigo-600/20 rounded-full blur-3xl pointer-events-none"></div>
        <div className="absolute -bottom-32 -right-32 w-80 h-80 bg-purple-600/20 rounded-full blur-3xl pointer-events-none"></div>

        <div className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden relative z-10 flex flex-col">
          {/* Header */}
          <div className="p-6 text-center border-b border-slate-800 bg-slate-950/60">
            <div className="w-14 h-14 mx-auto mb-3 bg-gradient-to-tr from-indigo-500 to-purple-600 rounded-2xl flex items-center justify-center text-2xl font-black text-white shadow-xl shadow-indigo-500/25">
              🛒
            </div>
            <h1 className="text-xl font-black text-white tracking-tight">AuraFlow POS</h1>
            <p className="text-xs text-slate-400 mt-1">Ingresa a tu punto de venta</p>
          </div>

          {/* Tab Switcher: Iniciar Sesión / Registrar Negocio */}
          <div className="flex border-b border-slate-800 bg-slate-950/40 text-xs">
            <button
              type="button"
              onClick={() => { setAuthMode("login"); setAuthError(""); }}
              className={`flex-1 py-3.5 font-bold border-b-2 transition flex items-center justify-center gap-1.5 ${authMode === 'login' ? 'border-indigo-500 text-indigo-400 bg-indigo-500/10' : 'border-transparent text-slate-400 hover:text-white'}`}
            >
              <span>🔐</span>
              <span>Iniciar Sesión</span>
            </button>
            <button
              type="button"
              onClick={() => { setAuthMode("register"); setAuthError(""); }}
              className={`flex-1 py-3.5 font-bold border-b-2 transition flex items-center justify-center gap-1.5 ${authMode === 'register' ? 'border-indigo-500 text-indigo-400 bg-indigo-500/10' : 'border-transparent text-slate-400 hover:text-white'}`}
            >
              <span>✨</span>
              <span>Crear Cuenta</span>
            </button>
          </div>

          {/* Form Content */}
          <div className="p-5">
            {authError && (
              <div className="mb-4 p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs flex items-center gap-2">
                <span>⚠️</span>
                <span>{authError}</span>
              </div>
            )}

            {authMode === "login" ? (
              <form onSubmit={submitLogin} className="space-y-3.5 text-xs">
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Correo Electrónico:</label>
                  <input
                    required
                    type="email"
                    name="email"
                    placeholder="ejemplo@comercio.com"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Contraseña:</label>
                  <input
                    required
                    type="password"
                    name="password"
                    placeholder="••••••••"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <button
                  type="submit"
                  disabled={authLoading}
                  className="w-full py-3 bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-600 hover:to-purple-700 text-white font-bold rounded-xl shadow-lg shadow-indigo-500/25 text-xs transition active:scale-98 mt-2"
                >
                  {authLoading ? "Verificando..." : "INGRESAR AL PUNTO DE VENTA"}
                </button>
              </form>
            ) : (
              <form onSubmit={submitRegister} className="space-y-3 text-xs">
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Nombre de tu Negocio:</label>
                  <input
                    required
                    name="business_name"
                    placeholder="Ej: Minisúper Boston"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Tipo de Comercio:</label>
                  <select
                    name="business_type"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
                  >
                    <option value="supermarket">🛒 Supermercado / Mini-Súper</option>
                    <option value="restaurant">🍽️ Restaurante / Bar / Cafetería</option>
                    <option value="retail">👗 Tienda Retail / Ropa / Moda</option>
                    <option value="services">🔧 Taller / Servicios</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Correo Administrador:</label>
                  <input
                    required
                    type="email"
                    name="email"
                    placeholder="admin@comercio.com"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Contraseña:</label>
                  <input
                    required
                    type="password"
                    name="password"
                    placeholder="••••••••"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <button
                  type="submit"
                  disabled={authLoading}
                  className="w-full py-3 bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-600 hover:to-purple-700 text-white font-bold rounded-xl shadow-lg shadow-indigo-500/25 text-xs transition active:scale-98 mt-2"
                >
                  {authLoading ? "Creando base de datos..." : "CREAR MI NEGOCIO Y BASE DE DATOS"}
                </button>
              </form>
            )}

            {/* Demo access */}
            <div className="mt-4 pt-3 border-t border-slate-800 text-center">
              <button
                type="button"
                onClick={enterDemoMode}
                className="text-xs text-slate-400 hover:text-indigo-300 transition"
              >
                ¿Quieres probar primero? <u className="font-semibold">Entrar como Demo →</u>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (authChecking || !config) {
    return (
      <div className="h-full flex items-center justify-center bg-slate-950 text-indigo-400">
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="font-semibold tracking-wide">Cargando comercio...</p>
        </div>
      </div>
    );
  }

  // Business Type details
  const bTypes = {
    supermarket: { label: "Supermercado & Abarrotes", icon: "🛒", badge: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30" },
    restaurant: { label: "Restaurante & Cafetería", icon: "🍽️", badge: "bg-amber-500/20 text-amber-300 border-amber-500/30" },
    retail: { label: "Tienda & Moda Retail", icon: "👗", badge: "bg-purple-500/20 text-purple-300 border-purple-500/30" },
    services: { label: "Taller & Servicios", icon: "🔧", badge: "bg-blue-500/20 text-blue-300 border-blue-500/30" },
  };

  const currentBType = bTypes[config.business_type] || bTypes.supermarket;

  return (
    <div className="h-full flex flex-col bg-slate-950 text-slate-100">

      {/* TOP HEADER / APP BAR */}
      <header className="safe-top safe-left safe-right bg-slate-900 border-b border-slate-800 px-3 sm:px-4 py-2 flex items-center justify-between shrink-0 gap-2">
        {/* Brand & Store Name */}
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 bg-gradient-to-tr from-indigo-600 to-violet-500 rounded-lg flex items-center justify-center font-black text-white shadow-lg shadow-indigo-500/20 shrink-0 text-sm">
            A
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-bold text-xs sm:text-sm tracking-tight text-white truncate max-w-[120px] sm:max-w-xs">{config.business_name}</span>
              <span className={`w-2 h-2 rounded-full shrink-0 ${haciendaOnline ? 'bg-emerald-400' : 'bg-amber-400'}`} title={haciendaOnline ? 'Hacienda v4.4 Conectado' : 'Hacienda Local'}></span>
              {/* Desktop Live Business Adapter dropdown */}
              <div className="relative group hidden sm:inline-block">
                <button className={`text-[10px] px-2 py-0.5 rounded-full border flex items-center gap-1 font-medium transition hover:brightness-110 ${currentBType.badge}`}>
                  <span>{currentBType.icon}</span>
                  <span>{currentBType.label}</span>
                  <span className="text-[8px] opacity-60">▼</span>
                </button>
                <div className="absolute left-0 top-full mt-1 w-56 bg-slate-800 border border-slate-700 rounded-xl shadow-2xl py-1 z-50 hidden group-hover:block backdrop-blur-md">
                  <div className="px-3 py-1.5 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Cambiar Modo de Negocio</div>
                  {Object.entries(bTypes).map(([k, val]) => (
                    <button
                      key={k}
                      onClick={() => handleSwitchBusinessType(k)}
                      className={`w-full text-left px-3 py-2 text-xs flex items-center gap-2 hover:bg-slate-700/70 transition ${config.business_type === k ? 'text-indigo-400 font-bold bg-indigo-500/10' : 'text-slate-200'}`}
                    >
                      <span className="text-base">{val.icon}</span>
                      <span>{val.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="text-[10px] sm:text-[11px] text-slate-400 flex items-center gap-1.5 truncate">
              <span className="truncate">{config.address}</span>
              <span className="hidden sm:inline">•</span>
              <span className={`hidden sm:inline-flex items-center gap-1 ${haciendaOnline ? 'text-emerald-400' : 'text-amber-400'}`}>
                {haciendaOnline ? 'Hacienda v4.4 Conectado' : 'Hacienda Modo Local'}
              </span>
            </div>
          </div>
        </div>

        {/* Center Navigation Tabs (Desktop only) */}
        <div className="hidden lg:flex items-center bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs">
          <button
            onClick={() => setActiveTab("pos")}
            className={`px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'pos' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
          >
            🛒 Caja / POS
          </button>
          {config.business_type === "restaurant" && (
            <button
              onClick={() => setActiveTab("tables")}
              className={`px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'tables' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
            >
              🍽️ Plano de Mesas
            </button>
          )}
          <button
            onClick={() => setActiveTab("kds")}
            className={`px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'kds' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
          >
            👨‍🍳 Cocina / KDS
          </button>
          <button
            onClick={() => { setActiveTab("sales"); loadSalesHistory(); }}
            className={`px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'sales' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
          >
            📊 Ventas e Historial
          </button>
          <button
            onClick={() => setActiveTab("products")}
            className={`px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'products' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
          >
            📦 Catálogo & Stock
          </button>
          <button
            onClick={() => setActiveTab("settings")}
            className={`px-3 py-1.5 rounded-lg font-medium transition flex items-center gap-1.5 ${activeTab === 'settings' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-slate-200'}`}
          >
            ⚙️ Configuración
          </button>
          <button
            onClick={openQrMenuModal}
            className="px-3 py-1.5 rounded-lg font-bold text-amber-300 hover:text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 transition flex items-center gap-1.5"
            title="Ver y descargar Código QR del Menú Digital para Clientes"
          >
            <span>📲</span>
            <span>Menú QR</span>
          </button>
        </div>

        {/* Right Actions: AI Cashier, Quick Shift, Mobile Menu Hamburger */}
        <div className="flex items-center gap-1.5">
          {/* AI Cashier Button */}
          <button
            onClick={() => setShowAiDrawer(true)}
            className="pulse-ai px-2.5 sm:px-3 py-1.5 bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-600 hover:to-purple-700 text-white text-xs font-bold rounded-lg shadow-md flex items-center gap-1 transition active:scale-95 shrink-0"
            title="Abrir Copiloto de IA"
          >
            <span className="text-xs sm:text-sm">✨</span>
            <span className="hidden sm:inline">Aura AI</span>
          </button>

          {/* Desktop-only quick shift & user */}
          <div className="hidden lg:flex items-center gap-2">
            <button
              onClick={() => setShowShiftModal(true)}
              className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition ${shift ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300' : 'bg-rose-950/40 border-rose-500/40 text-rose-300'}`}
            >
              <span className={`w-2 h-2 rounded-full ${shift ? 'bg-emerald-400' : 'bg-rose-400'}`}></span>
              <span>{shift ? `Caja Abierta (#${shift.id})` : 'Caja Cerrada'}</span>
            </button>

            <button
              onClick={() => setShowPinModal(true)}
              className="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-200 flex items-center gap-2 transition"
            >
              <div className="w-5 h-5 rounded-full bg-indigo-500/30 text-indigo-300 flex items-center justify-center text-[10px] font-black uppercase">
                {user ? user.username[0] : 'U'}
              </div>
              <span>{user ? user.name.split(' ')[0] : 'Cajero'}</span>
              <span className="text-[10px] opacity-50">PIN 🔄</span>
            </button>

            <button
              onClick={handleLogoutTenant}
              className="px-2.5 py-1.5 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 font-bold text-xs rounded-xl flex items-center gap-1 transition active:scale-95"
              title="Cerrar sesión de este negocio y volver al Login"
            >
              <span>🚪</span>
              <span>Salir</span>
            </button>
          </div>

          {/* Mobile Navigation Drawer Hamburger Button */}
          <button
            onClick={() => setShowMobileNav(true)}
            className="lg:hidden p-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl text-slate-200 transition active:scale-95 flex items-center justify-center"
            title="Abrir menú"
          >
            <span className="text-base font-bold leading-none">☰</span>
          </button>
        </div>
      </header>

      {/* MOBILE NAVIGATION DRAWER */}
      {showMobileNav && (
        <div className="fixed inset-0 z-50 lg:hidden flex justify-end bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-4/5 max-w-xs h-full bg-slate-900 border-l border-slate-800 flex flex-col p-4 safe-top safe-bottom overflow-y-auto animate-in slide-in-from-right duration-200 shadow-2xl">
            {/* Drawer Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-8 h-8 bg-indigo-600 rounded-lg flex items-center justify-center text-white font-black text-sm shrink-0">
                  A
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-bold text-white truncate">{config.business_name}</div>
                  <div className="text-[10px] text-slate-400 truncate">{user?.name || 'Cajero'}</div>
                </div>
              </div>
              <button
                onClick={() => setShowMobileNav(false)}
                className="w-8 h-8 rounded-lg bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center font-bold text-sm"
              >
                ✕
              </button>
            </div>

            {/* Cash Shift & PIN Switch */}
            <div className="grid grid-cols-2 gap-2 my-3">
              <button
                onClick={() => { setShowMobileNav(false); setShowShiftModal(true); }}
                className={`p-2.5 rounded-xl border text-[11px] font-semibold flex items-center justify-center gap-1.5 transition ${shift ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300' : 'bg-rose-950/40 border-rose-500/40 text-rose-300'}`}
              >
                <span className={`w-2 h-2 rounded-full ${shift ? 'bg-emerald-400' : 'bg-rose-400'}`}></span>
                <span>{shift ? 'Caja Abierta' : 'Caja Cerrada'}</span>
              </button>
              <button
                onClick={() => { setShowMobileNav(false); setShowPinModal(true); }}
                className="p-2.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 transition"
              >
                <span>👤</span>
                <span>Cambiar PIN</span>
              </button>
            </div>

            {/* Navigation Tabs */}
            <div className="space-y-1.5 flex-1 overflow-y-auto py-1">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 px-2 py-1">Módulos</div>
              <button
                onClick={() => { setActiveTab("pos"); setShowMobileNav(false); }}
                className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${activeTab === 'pos' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}
              >
                <span className="text-base">🛒</span>
                <span>Caja / POS</span>
              </button>
              {config.business_type === "restaurant" && (
                <button
                  onClick={() => { setActiveTab("tables"); setShowMobileNav(false); }}
                  className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${activeTab === 'tables' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}
                >
                  <span className="text-base">🍽️</span>
                  <span>Plano de Mesas</span>
                </button>
              )}
              <button
                onClick={() => { setActiveTab("kds"); setShowMobileNav(false); }}
                className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${activeTab === 'kds' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}
              >
                <span className="text-base">👨‍🍳</span>
                <span>Cocina / KDS</span>
              </button>
              <button
                onClick={() => { setActiveTab("sales"); loadSalesHistory(); setShowMobileNav(false); }}
                className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${activeTab === 'sales' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}
              >
                <span className="text-base">📊</span>
                <span>Ventas e Historial (D-104)</span>
              </button>
              <button
                onClick={() => { setActiveTab("products"); setShowMobileNav(false); }}
                className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${activeTab === 'products' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}
              >
                <span className="text-base">📦</span>
                <span>Catálogo & Stock</span>
              </button>
              <button
                onClick={() => { setActiveTab("settings"); setShowMobileNav(false); }}
                className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${activeTab === 'settings' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:bg-slate-800'}`}
              >
                <span className="text-base">⚙️</span>
                <span>Configuración</span>
              </button>
              <button
                onClick={() => { setShowMobileNav(false); openQrMenuModal(); }}
                className="w-full text-left px-3 py-2.5 rounded-xl text-xs font-bold text-amber-300 bg-amber-500/10 border border-amber-500/20 flex items-center gap-2.5 transition"
              >
                <span className="text-base">📲</span>
                <span>Menú QR Digital</span>
              </button>

              {/* Mode switch in drawer */}
              <div className="pt-3 border-t border-slate-800 mt-2">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 px-2 py-1">Giro del Negocio</div>
                <div className="space-y-1 mt-1">
                  {Object.entries(bTypes).map(([k, val]) => (
                    <button
                      key={k}
                      onClick={() => { handleSwitchBusinessType(k); setShowMobileNav(false); }}
                      className={`w-full text-left px-3 py-2 rounded-lg text-xs flex items-center gap-2 transition ${config.business_type === k ? 'text-indigo-400 font-bold bg-indigo-500/10' : 'text-slate-400 hover:bg-slate-800'}`}
                    >
                      <span>{val.icon}</span>
                      <span>{val.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Logout button */}
            <div className="pt-3 border-t border-slate-800">
              <button
                onClick={() => { setShowMobileNav(false); handleLogoutTenant(); }}
                className="w-full py-2.5 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition active:scale-98"
              >
                <span>🚪</span>
                <span>Cerrar Sesión</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MAIN VIEWPORT */}
      <div className="flex-1 flex overflow-hidden">

        {/* TAB 1: POS / CAJA */}
        {activeTab === "pos" && (
          <div className="flex-1 flex flex-col lg:flex-row overflow-hidden relative">

            {/* Mobile View Selector Bar (Solo en celulares) */}
            <div className="lg:hidden bg-slate-900 border-b border-slate-800 p-2 flex gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setMobilePosTab("catalog")}
                className={`flex-1 py-2 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 ${mobilePosTab === 'catalog' ? 'bg-indigo-600 text-white shadow' : 'bg-slate-950 text-slate-400'}`}
              >
                <span>📦</span>
                <span>Catálogo ({filteredProducts.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setMobilePosTab("cart")}
                className={`flex-1 py-2 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 ${mobilePosTab === 'cart' ? 'bg-indigo-600 text-white shadow' : 'bg-slate-950 text-slate-400'}`}
              >
                <span>🛒</span>
                <span>Carrito ({cartItems.length})</span>
                <span className="font-mono text-emerald-400 font-bold ml-1">₡{(currentOrder?.total || 0).toLocaleString("es-CR")}</span>
              </button>
            </div>

            {/* LEFT / CENTER: PRODUCTS & SEARCH */}
            <div className={`flex-1 flex-col bg-slate-950 border-r border-slate-800 overflow-hidden ${mobilePosTab === 'catalog' ? 'flex' : 'hidden lg:flex'}`}>
              {/* Search & Barcode input bar */}
              <div className="p-3 bg-slate-900/60 border-b border-slate-800 flex items-center gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-sm">🔍</span>
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={handleSearchKeyDown}
                    placeholder="Escanear código de barras o buscar producto (F2)..."
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-9 pr-24 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => setSearchQuery("")}
                      className="absolute right-12 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-white"
                    >
                      ✕
                    </button>
                  )}
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] bg-slate-800 text-slate-400 px-1.5 py-0.5 rounded font-mono border border-slate-700">
                    Enter ↵
                  </span>
                </div>

                {/* Camera Barcode Scanner Button */}
                <button
                  onClick={startCameraScanner}
                  className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 rounded-xl text-xs font-bold text-white flex items-center gap-1.5 shrink-0 shadow-md shadow-indigo-600/20 transition active:scale-95"
                  title="Escanear código de barras con la cámara del móvil o PC"
                >
                  <span>📷</span>
                  <span className="hidden sm:inline">Cámara</span>
                </button>

                {/* Quick Add Custom Product Button */}
                <button
                  onClick={() => setShowProductModal(true)}
                  className="px-3 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl text-xs font-semibold text-slate-300 flex items-center gap-1.5 shrink-0"
                >
                  <span>+</span>
                  <span className="hidden sm:inline">Nuevo Ítem</span>
                </button>
              </div>

              {/* Category Pills Bar */}
              <div className="px-3 py-2 bg-slate-900/30 border-b border-slate-800/80 flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
                <button
                  onClick={() => setSelectedCategory("all")}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition ${selectedCategory === 'all' ? 'bg-indigo-600 text-white' : 'bg-slate-800/70 text-slate-300 hover:bg-slate-800'}`}
                >
                  Todos ({products.length})
                </button>
                {categories.map(cat => {
                  const count = products.filter(p => p.category_id === cat.id).length;
                  return (
                    <button
                      key={cat.id}
                      onClick={() => setSelectedCategory(cat.id.toString())}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition flex items-center gap-1.5 ${selectedCategory === cat.id.toString() ? 'bg-indigo-600 text-white' : 'bg-slate-800/70 text-slate-300 hover:bg-slate-800'}`}
                    >
                      <span>{cat.name}</span>
                      <span className="text-[10px] opacity-60">({count})</span>
                    </button>
                  );
                })}
              </div>

              {/* Products Grid */}
              <div className="flex-1 overflow-y-auto p-3 relative">
                {filteredProducts.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-slate-500">
                    <span className="text-4xl mb-2">🔍</span>
                    <p className="text-sm">No se encontraron productos con "{searchQuery}"</p>
                    <button
                      onClick={() => setShowProductModal(true)}
                      className="mt-3 text-xs text-indigo-400 hover:underline"
                    >
                      ¿Deseas crear un nuevo producto con este nombre?
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-2.5 pb-20 lg:pb-3">
                    {filteredProducts.map(prod => (
                      <div
                        key={prod.id}
                        onClick={() => handleAddToCart(prod)}
                        className="bg-slate-900 hover:bg-slate-800/90 border border-slate-800 hover:border-indigo-500/50 rounded-xl p-3 flex flex-col justify-between cursor-pointer transition active:scale-95 group shadow-sm select-none"
                      >
                        <div>
                          <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1">
                            <span className="font-mono truncate">{prod.barcode || prod.sku || 'S/C'}</span>
                            {prod.unit === "kg" && (
                              <span className="bg-amber-500/20 text-amber-300 text-[10px] px-1.5 py-0.2 rounded font-bold">PESO (Kg)</span>
                            )}
                          </div>
                          <h4 className="font-semibold text-xs text-slate-100 group-hover:text-indigo-300 transition line-clamp-2">
                            {prod.name}
                          </h4>
                        </div>
                        <div className="mt-3 pt-2 border-t border-slate-800/80 flex items-end justify-between">
                          <div>
                            <div className="text-[10px] text-slate-400">IVA {prod.tax_rate}%</div>
                            <div className="text-sm font-bold text-white tracking-tight">
                              ₡{prod.price.toLocaleString("es-CR")}
                              {prod.unit === "kg" && <span className="text-[10px] font-normal text-slate-400">/kg</span>}
                            </div>
                          </div>
                          <div className="w-6 h-6 rounded-lg bg-indigo-500/20 text-indigo-400 group-hover:bg-indigo-600 group-hover:text-white flex items-center justify-center text-xs font-bold transition">
                            +
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Floating Mobile Cart Pill when items are in cart */}
                {mobilePosTab === "catalog" && cartItems.length > 0 && (
                  <div className="lg:hidden fixed bottom-4 inset-x-3 z-30 animate-in slide-in-from-bottom duration-200">
                    <button
                      type="button"
                      onClick={() => setMobilePosTab("cart")}
                      className="w-full bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold py-3 px-4 rounded-2xl shadow-2xl flex items-center justify-between border border-emerald-400/40 active:scale-98 transition shadow-emerald-500/30"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-xl">🛒</span>
                        <span className="text-xs font-bold">{cartItems.reduce((acc, i) => acc + i.quantity, 0)} {cartItems.length === 1 ? 'producto' : 'productos'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-base font-black">₡{(currentOrder?.total || 0).toLocaleString("es-CR")}</span>
                        <span className="bg-white/20 text-white text-[11px] px-2 py-0.5 rounded-lg font-bold">Ver Carrito ➔</span>
                      </div>
                    </button>
                  </div>
                )}
              </div>

              {/* Bottom quick action bar (Desktop only) */}
              <div className="hidden sm:flex p-2.5 bg-slate-900 border-t border-slate-800 items-center justify-between text-xs text-slate-400 shrink-0">
                <div className="flex items-center gap-3">
                  <span>Atajos: <kbd className="bg-slate-800 px-1 rounded text-slate-300">F2</kbd> Buscar</span>
                  <span><kbd className="bg-slate-800 px-1 rounded text-slate-300">F12</kbd> Cobrar</span>
                  <span><kbd className="bg-slate-800 px-1 rounded text-slate-300">Enter</kbd> Agregar código</span>
                </div>
                <div className="text-[11px] text-slate-500">
                  Total en catálogo: {products.length} productos
                </div>
              </div>
            </div>

            {/* RIGHT PANEL: CART / CURRENT ORDER */}
            <div className={`w-full lg:w-96 bg-slate-900 border-l border-slate-800 flex-col shrink-0 ${mobilePosTab === 'cart' ? 'flex' : 'hidden lg:flex'}`}>
              {/* Order Header */}
              <div className="p-3 border-b border-slate-800 flex items-center justify-between bg-slate-900/80">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-sm text-white">Orden #{currentOrder?.id || '—'}</span>
                    {selectedTable && (
                      <span className="bg-amber-500/20 text-amber-300 text-xs px-2 py-0.5 rounded-full font-semibold border border-amber-500/30">
                        {selectedTable.name}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400 truncate max-w-[200px]">
                    👤 {currentOrder?.customer_name || 'Cliente Contado'}
                  </div>
                </div>

                <div className="flex items-center gap-1">
                  {cartItems.length > 0 && (
                    <button
                      onClick={handleClearOrder}
                      className="p-1.5 text-slate-400 hover:text-rose-400 hover:bg-slate-800 rounded-lg transition"
                      title="Vaciar carrito"
                    >
                      🗑️
                    </button>
                  )}
                </div>
              </div>

              {/* Cart Items List */}
              <div className="flex-1 overflow-y-auto p-3 space-y-2">
                {cartItems.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-slate-500 text-center p-6">
                    <span className="text-4xl mb-2 opacity-50">🛒</span>
                    <p className="text-sm font-semibold">El carrito está vacío</p>
                    <p className="text-xs text-slate-600 mt-1">Haz clic en productos, escanea un código de barras o pídele a Aura AI</p>
                  </div>
                ) : (
                  cartItems.map(item => (
                    <div
                      key={item.id}
                      className="bg-slate-950 border border-slate-800/90 rounded-xl p-2.5 flex items-center justify-between text-xs"
                    >
                      <div className="flex-1 min-w-0 pr-2">
                        <div className="font-semibold text-slate-200 truncate">{item.product_name}</div>
                        <div className="text-[11px] text-slate-400">
                          ₡{item.unit_price.toLocaleString("es-CR")} c/u • IVA {item.tax_rate}%
                        </div>
                        {item.notes && (
                          <div className="text-[10px] text-amber-300 italic mt-0.5">Nota: {item.notes}</div>
                        )}
                      </div>

                      {/* Quantity Stepper */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => handleUpdateItemQty(item.id, item.quantity - 1)}
                          className="w-6 h-6 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold flex items-center justify-center transition"
                        >
                          -
                        </button>
                        <span className="w-8 text-center font-mono font-bold text-slate-100">
                          {item.quantity}
                        </span>
                        <button
                          onClick={() => handleUpdateItemQty(item.id, item.quantity + 1)}
                          className="w-6 h-6 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold flex items-center justify-center transition"
                        >
                          +
                        </button>
                      </div>

                      {/* Total */}
                      <div className="w-20 text-right font-mono font-bold text-slate-100 shrink-0 pl-2">
                        ₡{item.total.toLocaleString("es-CR")}
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Order Totals & Action Section */}
              <div className="p-3.5 safe-bottom bg-slate-950 border-t border-slate-800 space-y-2 shrink-0">
                <div className="text-xs space-y-1 text-slate-400">
                  <div className="flex justify-between">
                    <span>Subtotal:</span>
                    <span className="font-mono text-slate-200">₡{(currentOrder?.subtotal || 0).toLocaleString("es-CR")}</span>
                  </div>
                  {currentOrder?.discount > 0 && (
                    <div className="flex justify-between text-emerald-400">
                      <span>Descuento ({currentOrder.discount}%):</span>
                      <span className="font-mono">-₡{((currentOrder.subtotal * currentOrder.discount) / 100).toLocaleString("es-CR")}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span>IVA (Impuesto):</span>
                    <span className="font-mono text-slate-200">₡{(currentOrder?.tax || 0).toLocaleString("es-CR")}</span>
                  </div>
                  {config.business_type === "restaurant" && currentOrder?.service_charge > 0 && (
                    <div className="flex justify-between text-amber-400">
                      <span>10% Servicio Ley (Restaurante):</span>
                      <span className="font-mono">₡{(currentOrder.service_charge || 0).toLocaleString("es-CR")}</span>
                    </div>
                  )}
                </div>

                <div className="pt-2 border-t border-slate-800 flex justify-between items-baseline">
                  <span className="text-sm font-bold text-slate-300">TOTAL:</span>
                  <span className="text-2xl font-black text-white font-mono tracking-tight">
                    ₡{(currentOrder?.total || 0).toLocaleString("es-CR")}
                  </span>
                </div>

                {/* Sub buttons: Descuento, Cliente */}
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    onClick={handleApplyDiscount}
                    className="py-1.5 px-2 bg-slate-800 hover:bg-slate-700 rounded-lg text-xs font-semibold text-slate-300 transition"
                  >
                    🏷️ Descuento
                  </button>
                  <button
                    onClick={() => {
                      const name = prompt("Nombre o Razón Social del Cliente:", currentOrder?.customer_name || "");
                      if (name !== null) {
                        const idNum = prompt("Cédula / Cédula Jurídica / DIMEX:", currentOrder?.customer_id || "");
                        const email = prompt("Correo electrónico para factura:", currentOrder?.customer_email || "");
                        fetch("/api/orders/customer", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ order_id: currentOrder.id, customer_name: name, customer_id: idNum, customer_email: email })
                        }).then(r => r.json()).then(d => { if (d.ok) setCurrentOrder(d.order); });
                      }
                    }}
                    className="py-1.5 px-2 bg-slate-800 hover:bg-slate-700 rounded-lg text-xs font-semibold text-slate-300 transition"
                  >
                    👤 Asignar Cliente
                  </button>
                </div>

                {/* Big Checkout Button */}
                <button
                  disabled={cartItems.length === 0}
                  onClick={openCheckout}
                  className={`w-full py-3.5 rounded-xl font-bold text-sm tracking-wide shadow-lg flex items-center justify-center gap-2 transition active:scale-98 ${cartItems.length > 0 ? 'bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-600 hover:to-teal-700 text-white shadow-emerald-500/20' : 'bg-slate-800 text-slate-500 cursor-not-allowed'}`}
                >
                  <span>💳 COBRAR</span>
                  <span className="font-mono text-base">₡{(currentOrder?.total || 0).toLocaleString("es-CR")}</span>
                  <span className="text-[10px] bg-black/20 px-1.5 py-0.5 rounded font-mono">(F12)</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: RESTAURANT TABLES */}
        {activeTab === "tables" && (
          <div className="flex-1 p-6 overflow-y-auto bg-slate-950">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-xl font-bold text-white">Plano de Mesas y Zonas</h2>
                <p className="text-xs text-slate-400">Control de comandas, cuentas abiertas y estado de servicio</p>
              </div>
              <button
                onClick={() => { setSelectedTable(null); setActiveTab("pos"); }}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-xs font-semibold rounded-xl text-slate-200"
              >
                Venta Rápida en Barra (Sin Mesa)
              </button>
            </div>

            {/* Group by zones */}
            {["Salón Principal", "Terraza", "Barra", "VIP"].map(zone => {
              const zoneTables = tables.filter(t => t.zone === zone);
              if (zoneTables.length === 0) return null;
              return (
                <div key={zone} className="mb-6">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-3 flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-indigo-500"></span>
                    {zone} ({zoneTables.length})
                  </h3>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                    {zoneTables.map(tbl => {
                      const isOccupied = tbl.status === "ocupada";
                      return (
                        <div
                          key={tbl.id}
                          onClick={() => {
                            setSelectedTable(tbl);
                            setActiveTab("pos");
                          }}
                          className={`p-4 rounded-2xl border transition cursor-pointer select-none flex flex-col justify-between ${isOccupied ? 'bg-amber-950/30 border-amber-500/40 hover:border-amber-400' : 'bg-slate-900 border-slate-800 hover:border-slate-700'}`}
                        >
                          <div>
                            <div className="flex items-center justify-between mb-2">
                              <span className="text-lg font-black text-white">#{tbl.number}</span>
                              <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase ${isOccupied ? 'bg-amber-500/20 text-amber-300' : 'bg-emerald-500/20 text-emerald-300'}`}>
                                {isOccupied ? 'Ocupada' : 'Libre'}
                              </span>
                            </div>
                            <div className="text-xs font-semibold text-slate-200">{tbl.name}</div>
                            <div className="text-[11px] text-slate-500">Capacidad: {tbl.capacity} personas</div>
                          </div>

                          <div className="mt-4 pt-2 border-t border-slate-800/80 flex items-center justify-between">
                            <span className="text-xs text-slate-400">{isOccupied ? 'Consumo:' : 'Disponible'}</span>
                            <span className="font-mono font-bold text-sm text-white">
                              {isOccupied ? `₡${(tbl.order_total || 0).toLocaleString("es-CR")}` : '—'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* TAB: KDS / PANTALLA DE COCINA Y BAR */}
        {activeTab === "kds" && (
          <div className="flex-1 p-6 overflow-y-auto bg-slate-950">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-xl font-bold text-white flex items-center gap-2">
                  <span>👨‍🍳</span>
                  <span>Pantalla de Cocina & Bar (KDS en Vivo)</span>
                </h2>
                <p className="text-xs text-slate-400">Comandas en tiempo real, notas de preparación y despacho de comandas</p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500 flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping"></span>
                  Actualización en vivo
                </span>
                <button
                  onClick={loadKdsOrders}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs font-semibold rounded-lg text-slate-200"
                >
                  🔄 Refrescar
                </button>
              </div>
            </div>

            {kdsOrders.length === 0 ? (
              <div className="h-72 flex flex-col items-center justify-center text-slate-500 text-center border-2 border-dashed border-slate-800 rounded-3xl p-8">
                <span className="text-5xl mb-3">🍳</span>
                <p className="font-bold text-base text-slate-300">¡Cocina al día! No hay pedidos pendientes</p>
                <p className="text-xs text-slate-500 mt-1">Los pedidos ingresados en la caja o mesas aparecerán aquí automáticamente.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {kdsOrders.map(order => {
                  const minutesAgo = Math.floor((Date.now() - new Date(order.created_at).getTime()) / 60000);
                  const isUrgent = minutesAgo >= 15;
                  const allDone = order.items.every(it => it.kitchen_status === "listo");

                  return (
                    <div
                      key={order.id}
                      className={`rounded-2xl border flex flex-col justify-between overflow-hidden shadow-xl transition ${isUrgent ? 'bg-rose-950/20 border-rose-500/50' : 'bg-slate-900 border-slate-800'}`}
                    >
                      {/* Order Card Header */}
                      <div className={`p-3.5 border-b flex items-center justify-between ${isUrgent ? 'bg-rose-950/40 border-rose-500/30' : 'bg-slate-950 border-slate-800'}`}>
                        <div className="flex items-center gap-2">
                          <span className="font-black text-base text-white">#{order.id}</span>
                          {order.table_name ? (
                            <span className="bg-amber-500/20 text-amber-300 text-xs px-2.5 py-0.5 rounded-full font-bold border border-amber-500/30">
                              {order.table_name}
                            </span>
                          ) : (
                            <span className="bg-indigo-500/20 text-indigo-300 text-xs px-2.5 py-0.5 rounded-full font-bold">
                              Para Llevar
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-xs font-mono font-bold">
                          <span className={isUrgent ? 'text-rose-400 animate-pulse' : 'text-slate-400'}>
                            ⏱️ {minutesAgo >= 0 ? `${minutesAgo} min` : 'Ahora'}
                          </span>
                        </div>
                      </div>

                      {/* Items List */}
                      <div className="p-3.5 space-y-2 flex-1 overflow-y-auto max-h-72">
                        {order.items.map(it => {
                          const isDone = it.kitchen_status === "listo";
                          const isCooking = it.kitchen_status === "cocinando";

                          return (
                            <div
                              key={it.id}
                              className={`p-2.5 rounded-xl border flex items-center justify-between text-xs transition ${isDone ? 'bg-emerald-950/20 border-emerald-500/30 opacity-60' : isCooking ? 'bg-amber-950/20 border-amber-500/30' : 'bg-slate-950/80 border-slate-800/80'}`}
                            >
                              <div className="flex-1 pr-2">
                                <div className="flex items-center gap-2">
                                  <span className="font-black text-sm text-indigo-300 font-mono">
                                    {it.quantity}x
                                  </span>
                                  <span className={`font-bold ${isDone ? 'line-through text-slate-400' : 'text-white'}`}>
                                    {it.product_name}
                                  </span>
                                </div>
                                {it.notes && (
                                  <div className="text-[11px] font-bold text-amber-300 bg-amber-500/10 px-2 py-0.5 rounded mt-1 inline-block border border-amber-500/20">
                                    ⚠️ {it.notes}
                                  </div>
                                )}
                              </div>

                              <button
                                onClick={() => updateKdsItemStatus(it.id, isDone ? "pendiente" : isCooking ? "listo" : "cocinando")}
                                className={`px-2.5 py-1 rounded-lg font-bold text-[11px] transition ${isDone ? 'bg-emerald-600 text-white' : isCooking ? 'bg-amber-500 text-black' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
                              >
                                {isDone ? '✓ Listo' : isCooking ? '🔥 En Fuego' : '⏳ Preparar'}
                              </button>
                            </div>
                          );
                        })}
                      </div>

                      {/* Footer Actions */}
                      <div className="p-3 bg-slate-950 border-t border-slate-800 flex items-center justify-between">
                        <span className="text-[11px] text-slate-400">
                          {order.customer_name || 'Cliente'}
                        </span>
                        <button
                          onClick={() => markOrderDoneKds(order.id)}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition shadow ${allDone ? 'bg-emerald-600 text-white' : 'bg-indigo-600 hover:bg-indigo-700 text-white'}`}
                        >
                          {allDone ? '✓ Todo Listo' : 'Marcar Todo Listo'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: CATALOG & STOCK */}
        {activeTab === "products" && (
          <div className="flex-1 p-6 overflow-y-auto bg-slate-950">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-xl font-bold text-white">Catálogo de Productos e Inventario</h2>
                <p className="text-xs text-slate-400">Administra precios, existencias y códigos de barras</p>
              </div>
              <button
                onClick={() => setShowProductModal(true)}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-xs font-bold rounded-xl text-white shadow-lg shadow-indigo-600/20"
              >
                + Crear Nuevo Producto
              </button>
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-950 text-slate-400 font-semibold border-b border-slate-800">
                    <tr>
                      <th className="p-3">CÓDIGO / SKU</th>
                      <th className="p-3">NOMBRE</th>
                      <th className="p-3">CATEGORÍA</th>
                      <th className="p-3">PRECIO</th>
                      <th className="p-3">IVA</th>
                      <th className="p-3">STOCK</th>
                      <th className="p-3">MODO NEGOCIO</th>
                      <th className="p-3 text-right">ACCIONES</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-slate-300">
                    {products.map(p => (
                      <tr key={p.id} className="hover:bg-slate-800/40">
                        <td className="p-3 font-mono text-slate-400">{p.barcode || p.sku}</td>
                        <td className="p-3 font-bold text-white">{p.name}</td>
                        <td className="p-3">{p.category_name || 'General'}</td>
                        <td className="p-3 font-mono font-semibold text-white">₡{p.price.toLocaleString("es-CR")}</td>
                        <td className="p-3">{p.tax_rate}%</td>
                        <td className="p-3">
                          <span className={`px-2 py-0.5 rounded font-mono font-bold ${p.stock <= p.min_stock ? 'bg-rose-500/20 text-rose-300' : 'bg-emerald-500/20 text-emerald-300'}`}>
                            {p.stock} {p.unit}
                          </span>
                        </td>
                        <td className="p-3 uppercase text-[10px] font-semibold text-slate-400">{p.business_type}</td>
                        <td className="p-3 text-right">
                          <button
                            onClick={() => {
                              const newPrice = prompt(`Nuevo precio para ${p.name}:`, p.price);
                              if (newPrice !== null) {
                                fetch(`/api/products/${p.id}`, {
                                  method: "PUT",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ price: parseFloat(newPrice) })
                                }).then(r => r.json()).then(d => { if (d.ok) loadProducts(config.business_type); });
                              }
                            }}
                            className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded mr-1"
                          >
                            Precio
                          </button>
                          <button
                            onClick={() => {
                              const newStock = prompt(`Ajustar stock de ${p.name}:`, p.stock);
                              if (newStock !== null) {
                                fetch(`/api/products/${p.id}`, {
                                  method: "PUT",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ stock: parseFloat(newStock) })
                                }).then(r => r.json()).then(d => { if (d.ok) loadProducts(config.business_type); });
                              }
                            }}
                            className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded"
                          >
                            Stock
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: SALES & HISTORY */}
        {activeTab === "sales" && (
          <div className="flex-1 p-6 overflow-y-auto bg-slate-950">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-xl font-bold text-white">Historial de Ventas y Comprobantes</h2>
                <p className="text-xs text-slate-400">Comprobantes emitidos (Tiquete y Factura Electrónica Hacienda)</p>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href="/api/reports/sales-csv"
                  download
                  className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-xs font-bold rounded-lg text-white flex items-center gap-1.5 shadow-md shadow-emerald-600/20 transition"
                  title="Descargar reporte oficial de ventas para contabilidad y declaración D-104"
                >
                  <span>📊</span>
                  <span>Exportar Excel (D-104)</span>
                </a>
                <button
                  onClick={loadSalesHistory}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs font-semibold rounded-lg text-slate-200 flex items-center gap-1"
                >
                  🔄 Actualizar
                </button>
              </div>
            </div>

            {/* Dashboard summary cards */}
            {dashboardStats?.stats && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
                <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                  <div className="text-[11px] text-slate-400 font-semibold uppercase">Ventas de Hoy</div>
                  <div className="text-xl font-black text-white mt-1">
                    ₡{(dashboardStats.stats.total_revenue || 0).toLocaleString("es-CR")}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">{dashboardStats.stats.total_sales} transacciones</div>
                </div>

                <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                  <div className="text-[11px] text-slate-400 font-semibold uppercase">Efectivo</div>
                  <div className="text-xl font-black text-emerald-400 mt-1">
                    ₡{(dashboardStats.stats.cash_total || 0).toLocaleString("es-CR")}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">Caja física</div>
                </div>

                <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                  <div className="text-[11px] text-slate-400 font-semibold uppercase">Tarjeta / POS</div>
                  <div className="text-xl font-black text-indigo-400 mt-1">
                    ₡{(dashboardStats.stats.card_total || 0).toLocaleString("es-CR")}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">Cobro con datafono</div>
                </div>

                <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                  <div className="text-[11px] text-slate-400 font-semibold uppercase">SINPE Móvil</div>
                  <div className="text-xl font-black text-amber-400 mt-1">
                    ₡{(dashboardStats.stats.sinpe_total || 0).toLocaleString("es-CR")}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">Transferencias</div>
                </div>
              </div>
            )}

            {/* Sales Table */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-950 text-slate-400 font-semibold border-b border-slate-800">
                    <tr>
                      <th className="p-3">CONSECUTIVO</th>
                      <th className="p-3">FECHA</th>
                      <th className="p-3">CLIENTE</th>
                      <th className="p-3">TIPO</th>
                      <th className="p-3">MÉTODO PAGO</th>
                      <th className="p-3">TOTAL</th>
                      <th className="p-3">HACIENDA</th>
                      <th className="p-3 text-right">TICKET</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-slate-300">
                    {salesHistory.map(s => (
                      <tr key={s.id} className="hover:bg-slate-800/40">
                        <td className="p-3 font-mono font-bold text-white">{s.consecutive}</td>
                        <td className="p-3 text-slate-400">{s.created_at}</td>
                        <td className="p-3">{s.customer_name}</td>
                        <td className="p-3">
                          <span className="bg-slate-800 text-slate-300 px-2 py-0.5 rounded text-[10px] font-bold">
                            {s.doc_type === "01" ? "Factura Electrónica" : s.doc_type === "04" ? "Tiquete Electrónico" : "Ticket Simple"}
                          </span>
                        </td>
                        <td className="p-3">
                          {s.payment_method === "01" ? "Efectivo" : s.payment_method === "02" ? "Tarjeta" : s.payment_method === "04" ? "SINPE" : "Mixto"}
                        </td>
                        <td className="p-3 font-mono font-bold text-emerald-400">₡{s.total.toLocaleString("es-CR")}</td>
                        <td className="p-3">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${s.hacienda_status === 'aceptado' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-blue-500/20 text-blue-300'}`}>
                            {s.hacienda_status}
                          </span>
                        </td>
                        <td className="p-3 text-right">
                          <button
                            onClick={() => {
                              setReceiptSaleId(s.id);
                              setReceiptHtmlUrl(`/api/sales/${s.id}/receipt-html`);
                              setShowReceiptModal(true);
                            }}
                            className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded font-medium text-xs shadow"
                          >
                            🖨️ Ver Ticket
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 5: SETTINGS */}
        {activeTab === "settings" && (
          <div className="flex-1 p-6 overflow-y-auto bg-slate-950">
            <div className="max-w-4xl mx-auto space-y-6">
              <div>
                <h2 className="text-xl font-bold text-white">Configuración del Negocio & Facturación</h2>
                <p className="text-xs text-slate-400">Personaliza los datos de tu empresa, moneda y tickets para empezar a vender</p>
              </div>

              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl">
                <h3 className="text-sm font-bold text-white mb-4 flex items-center gap-2">
                  <span>🏢</span>
                  <span>Datos Fiscales y Comerciales</span>
                </h3>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const fd = new FormData(e.target);
                    const payload = {
                      business_name: fd.get("business_name"),
                      commercial_name: fd.get("commercial_name"),
                      id_number: fd.get("id_number"),
                      phone: fd.get("phone"),
                      email: fd.get("email"),
                      address: fd.get("address"),
                      receipt_header: fd.get("receipt_header"),
                      receipt_footer: fd.get("receipt_footer"),
                      service_charge_percent: parseFloat(fd.get("service_charge_percent") || 10)
                    };

                    fetch("/api/config", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(payload)
                    }).then(r => r.json()).then(d => {
                      if (d.ok) {
                        playSound("success");
                        setConfig(d.config);
                        alert("¡Datos del negocio guardados correctamente!");
                      }
                    });
                  }}
                  className="space-y-4 text-xs"
                >
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Nombre Legal / Razón Social:</label>
                      <input name="business_name" defaultValue={config.business_name} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Nombre Comercial (Fantasía):</label>
                      <input name="commercial_name" defaultValue={config.commercial_name} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Cédula Física / Jurídica:</label>
                      <input name="id_number" defaultValue={config.id_number} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono" />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Teléfono del Local:</label>
                      <input name="phone" defaultValue={config.phone} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Correo de Facturación:</label>
                      <input name="email" defaultValue={config.email} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                    </div>
                  </div>

                  <div>
                    <label className="block text-slate-400 mb-1 font-semibold">Dirección Física Completa:</label>
                    <input name="address" defaultValue={config.address} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Encabezado de Ticket Impreso:</label>
                      <input name="receipt_header" defaultValue={config.receipt_header} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1 font-semibold">Pie de Página de Ticket:</label>
                      <input name="receipt_footer" defaultValue={config.receipt_footer} className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" />
                    </div>
                  </div>

                  <div className="pt-2 flex justify-end">
                    <button type="submit" className="px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-lg shadow-indigo-600/20">
                      💾 Guardar Cambios
                    </button>
                  </div>
                </form>
              </div>

              {/* Reset Demo Data Card */}
              <div className="bg-slate-900 border border-rose-900/40 rounded-2xl p-6 shadow-xl">
                <h3 className="text-sm font-bold text-rose-300 mb-2 flex items-center gap-2">
                  <span>🧹</span>
                  <span>Puesta a Punto: Reiniciar Datos de Prueba</span>
                </h3>
                <p className="text-xs text-slate-400 mb-4">
                  Si deseas empezar a vender a clientes reales con la caja y ventas en cero, haz clic aquí. Se conservará todo tu catálogo de productos pero se limpiarán las órdenes y ventas de prueba.
                </p>
                <button
                  onClick={() => {
                    if (confirm("¿Estás seguro de que deseas limpiar las ventas y órdenes de prueba? La caja quedará en cero lista para tu primer cliente real.")) {
                      fetch("/api/sales/reset-demo", { method: "POST" })
                        .then(r => r.json())
                        .then(d => {
                          alert(d.message);
                          loadCurrentOrder();
                          loadSalesHistory();
                          loadShift();
                        });
                    }
                  }}
                  className="px-4 py-2 bg-rose-600/20 hover:bg-rose-600/40 border border-rose-500/30 text-rose-300 font-bold text-xs rounded-xl transition"
                >
                  Reiniciar Ventas de Prueba y Poner Caja a Cero
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ---------------------------------------------------- */}
      {/* CHECKOUT MODAL */}
      {/* ---------------------------------------------------- */}
      {showCheckoutModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-xl bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900">
              <div className="flex items-center gap-2">
                <span className="text-xl">💳</span>
                <h3 className="font-bold text-base text-white">Finalizar Venta & Facturación</h3>
              </div>
              <button onClick={() => setShowCheckoutModal(false)} className="text-slate-400 hover:text-white text-lg">✕</button>
            </div>

            <div className="p-6 space-y-5 overflow-y-auto max-h-[80vh]">
              {/* Total To Pay Display */}
              <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4 flex items-center justify-between">
                <div>
                  <span className="text-xs text-slate-400 font-semibold uppercase">Total a Cobrar</span>
                  <div className="text-3xl font-black text-white font-mono mt-0.5">
                    ₡{(currentOrder?.total || 0).toLocaleString("es-CR")}
                  </div>
                </div>
                <div className="text-right text-xs text-slate-400">
                  <div>Subtotal: ₡{(currentOrder?.subtotal || 0).toLocaleString("es-CR")}</div>
                  <div>IVA: ₡{(currentOrder?.tax || 0).toLocaleString("es-CR")}</div>
                </div>
              </div>

              {/* Document Type Selector (Hacienda CR) */}
              <div>
                <label className="block text-xs font-bold uppercase text-slate-300 mb-2">
                  Tipo de Comprobante Hacienda:
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: "04", label: "Tiquete Electrónico", desc: "Consumidor final" },
                    { id: "01", label: "Factura Electrónica", desc: "Con cédula jurídica/física" },
                    { id: "00", label: "Ticket Interno", desc: "Sin Hacienda" }
                  ].map(dt => (
                    <button
                      key={dt.id}
                      type="button"
                      onClick={() => setCheckoutDocType(dt.id)}
                      className={`p-3 rounded-xl border text-left transition ${checkoutDocType === dt.id ? 'bg-indigo-600/20 border-indigo-500 text-white shadow-sm' : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'}`}
                    >
                      <div className="font-bold text-xs">{dt.label}</div>
                      <div className="text-[10px] opacity-70 mt-0.5">{dt.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Customer Information (if Factura) */}
              {checkoutDocType === "01" && (
                <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-3">
                  <div className="text-xs font-bold text-slate-300">Datos del Receptor / Cliente (Requerido para Factura):</div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] text-slate-400">Nombre / Razón Social:</label>
                      <input
                        type="text"
                        value={checkoutCustomer.name}
                        onChange={(e) => setCheckoutCustomer({ ...checkoutCustomer, name: e.target.value })}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                        placeholder="Ej: Inversiones ABC S.A."
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400">Cédula / Cédula Jurídica:</label>
                      <input
                        type="text"
                        value={checkoutCustomer.id_number}
                        onChange={(e) => setCheckoutCustomer({ ...checkoutCustomer, id_number: e.target.value })}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                        placeholder="Ej: 3101123456"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400">Correo Electrónico (Para envío de XML y PDF):</label>
                    <input
                      type="email"
                      value={checkoutCustomer.email}
                      onChange={(e) => setCheckoutCustomer({ ...checkoutCustomer, email: e.target.value })}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                      placeholder="facturacion@cliente.com"
                    />
                  </div>
                </div>
              )}

              {/* Payment Method Selector */}
              <div>
                <label className="block text-xs font-bold uppercase text-slate-300 mb-2">
                  Método de Pago:
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: "01", label: "💵 Efectivo" },
                    { id: "02", label: "💳 Tarjeta" },
                    { id: "04", label: "📱 SINPE Móvil" }
                  ].map(pm => (
                    <button
                      key={pm.id}
                      type="button"
                      onClick={() => setCheckoutPaymentMethod(pm.id)}
                      className={`p-3 rounded-xl border text-center font-bold text-xs transition ${checkoutPaymentMethod === pm.id ? 'bg-indigo-600 border-indigo-500 text-white shadow-md' : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'}`}
                    >
                      {pm.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Cash Amount & Fast Presets (if Cash) */}
              {checkoutPaymentMethod === "01" && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold uppercase text-slate-300">
                      Monto Recibido del Cliente:
                    </label>
                    {parseFloat(checkoutAmountPaid) >= currentOrder?.total && (
                      <span className="text-xs font-bold text-emerald-400">
                        Cambio: ₡{(parseFloat(checkoutAmountPaid) - currentOrder.total).toLocaleString("es-CR")}
                      </span>
                    )}
                  </div>
                  <input
                    type="number"
                    value={checkoutAmountPaid}
                    onChange={(e) => setCheckoutAmountPaid(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-lg font-mono font-bold text-white focus:outline-none focus:border-indigo-500"
                    placeholder="Monto entregado"
                  />
                  {/* Costa Rica Colones Quick Cash Buttons */}
                  <div className="grid grid-cols-6 gap-1.5 pt-1">
                    {[1000, 2000, 5000, 10000, 20000].map(val => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => setCheckoutAmountPaid(val.toString())}
                        className="p-1.5 bg-slate-800 hover:bg-slate-700 rounded-lg text-xs font-mono font-semibold text-slate-200 transition text-center"
                      >
                        ₡{val.toLocaleString()}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setCheckoutAmountPaid(currentOrder?.total.toString())}
                      className="p-1.5 bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-300 border border-indigo-500/30 rounded-lg text-xs font-bold transition text-center"
                    >
                      Exacto
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 bg-slate-950 border-t border-slate-800 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowCheckoutModal(false)}
                className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-400 hover:text-white"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={checkoutLoading}
                onClick={handleConfirmCheckout}
                className="px-6 py-2.5 bg-emerald-500 hover:bg-emerald-600 font-bold text-xs rounded-xl text-white shadow-lg shadow-emerald-500/20 flex items-center gap-2 transition"
              >
                {checkoutLoading ? 'Emitiendo comprobante...' : '✓ CONFIRMAR COBRO E IMPRIMIR'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* THERMAL RECEIPT PREVIEW MODAL */}
      {/* ---------------------------------------------------- */}
      {showReceiptModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-sm bg-white text-slate-950 rounded-2xl shadow-2xl overflow-hidden flex flex-col">
            <div className="p-3 bg-slate-100 border-b border-slate-200 flex items-center justify-between">
              <span className="font-bold text-xs text-slate-800">Vista Previa de Comprobante</span>
              <button onClick={() => setShowReceiptModal(false)} className="text-slate-500 hover:text-black font-bold">✕</button>
            </div>
            <div className="flex-1 h-[450px] p-2 bg-white">
              <iframe src={receiptHtmlUrl} className="w-full h-full border-0"></iframe>
            </div>
            <div className="p-3 bg-slate-100 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                onClick={() => setShowReceiptModal(false)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900"
              >
                Cerrar
              </button>
              <button
                onClick={() => window.open(receiptHtmlUrl, '_blank')}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-lg shadow"
              >
                🖨️ Abrir / Imprimir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* WEIGHT SCALE MODAL (FOR SUPERMARKET ITEMS BY KG) */}
      {/* ---------------------------------------------------- */}
      {weightModalProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span>⚖️</span>
                <span>Balanza / Peso de Producto</span>
              </h3>
              <button onClick={() => setWeightModalProduct(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl mb-4">
              <div className="font-bold text-white text-sm">{weightModalProduct.name}</div>
              <div className="text-xs text-slate-400 mt-1">Precio por kilogramo: ₡{weightModalProduct.price.toLocaleString("es-CR")}/kg</div>
            </div>

            <label className="block text-xs font-bold uppercase text-slate-400 mb-2">
              Peso en Kilogramos (kg):
            </label>
            <input
              type="number"
              step="0.05"
              autoFocus
              value={weightInput}
              onChange={(e) => setWeightInput(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-3 text-2xl font-mono font-bold text-white mb-4 text-center"
            />

            <div className="grid grid-cols-4 gap-2 mb-6">
              {["0.25", "0.50", "1.00", "2.00"].map(w => (
                <button
                  key={w}
                  onClick={() => setWeightInput(w)}
                  className="py-1.5 bg-slate-800 hover:bg-slate-700 text-xs font-mono font-bold rounded-lg text-slate-300"
                >
                  {w} kg
                </button>
              ))}
            </div>

            <div className="flex justify-between items-center pt-2 border-t border-slate-800">
              <div className="text-xs text-slate-400">
                Total estimado: <b className="text-white font-mono text-sm">₡{Math.round((parseFloat(weightInput) || 0) * weightModalProduct.price).toLocaleString("es-CR")}</b>
              </div>
              <button
                onClick={confirmWeightAdd}
                className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl shadow-lg"
              >
                Agregar al Carrito
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* QUICK CASHIER PIN SWITCH MODAL */}
      {/* ---------------------------------------------------- */}
      {showPinModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <span>🔐</span>
                <span>Cambio Rápido de Cajero</span>
              </h3>
              <button onClick={() => setShowPinModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <p className="text-xs text-slate-400 mb-4">
              Ingresa tu PIN de 4 dígitos para identificarte en el punto de venta:
            </p>

            <div className="grid grid-cols-3 gap-2 mb-4">
              {users.map(u => (
                <div key={u.id} className="p-2 bg-slate-950 border border-slate-800 rounded-lg text-center">
                  <div className="font-bold text-xs text-white truncate">{u.name.split(' ')[0]}</div>
                  <div className="text-[10px] text-slate-500 uppercase">{u.role}</div>
                  <div className="text-[10px] text-indigo-400 font-mono mt-0.5">
                    {u.username === 'admin' ? 'PIN: 1234' : u.username === 'cajero1' ? 'PIN: 1111' : 'PIN: 2222'}
                  </div>
                </div>
              ))}
            </div>

            <input
              type="password"
              maxLength="4"
              autoFocus
              placeholder="••••"
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.target.value.length >= 4) {
                  handlePinSwitch(e.target.value);
                }
              }}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-3 text-center text-2xl font-mono tracking-widest text-white mb-4 focus:outline-none focus:border-indigo-500"
            />

            <div className="text-center text-[11px] text-slate-500">
              Presiona Enter después de ingresar el PIN
            </div>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* CASH SHIFT (APERTURA Y CIERRE DE CAJA) MODAL */}
      {/* ---------------------------------------------------- */}
      {showShiftModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <span>💰</span>
                <span>Control de Turno de Caja</span>
              </h3>
              <button onClick={() => setShowShiftModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            {shift ? (
              <div className="space-y-4">
                <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-2 text-xs">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Turno Activo:</span>
                    <span className="font-bold text-white">#{shift.id}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Apertura:</span>
                    <span className="text-slate-200">{shift.opened_at}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Cajero:</span>
                    <span className="text-slate-200">{shift.user_name}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Fondo Inicial:</span>
                    <span className="font-mono text-emerald-400 font-bold">₡{shift.initial_cash.toLocaleString("es-CR")}</span>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Arqueo de Cierre (Efectivo real en caja):
                  </label>
                  <input
                    id="closeCashInput"
                    type="number"
                    placeholder="Monto total contado en caja"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm font-mono text-white mb-3"
                  />
                  <button
                    onClick={() => {
                      const input = document.getElementById("closeCashInput");
                      const val = parseFloat(input.value) || 0;
                      fetch("/api/shifts/close", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ actual_cash: val })
                      }).then(r => r.json()).then(d => {
                        if (d.ok) {
                          alert(`Turno cerrado. Diferencia de arqueo: ₡${d.shift.difference}`);
                          setShift(null);
                          setShowShiftModal(false);
                        } else {
                          alert(d.error);
                        }
                      });
                    }}
                    className="w-full py-2.5 bg-rose-600 hover:bg-rose-700 font-bold text-xs rounded-xl text-white shadow-lg shadow-rose-600/20"
                  >
                    CERRAR TURNO DE CAJA
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <p className="text-xs text-slate-400">
                  No hay un turno de caja abierto en este momento. Ingresa el fondo de sencillo para iniciar:
                </p>
                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Fondo Inicial de Caja (₡):
                  </label>
                  <input
                    id="openCashInput"
                    type="number"
                    defaultValue="25000"
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-base font-mono font-bold text-white mb-3"
                  />
                  <button
                    onClick={() => {
                      const input = document.getElementById("openCashInput");
                      const val = parseFloat(input.value) || 0;
                      fetch("/api/shifts/open", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ initial_cash: val })
                      }).then(r => r.json()).then(d => {
                        if (d.ok) {
                          setShift(d.shift);
                          setShowShiftModal(false);
                          playSound("success");
                        } else {
                          alert(d.error);
                        }
                      });
                    }}
                    className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 font-bold text-xs rounded-xl text-white shadow-lg shadow-emerald-600/20"
                  >
                    ABRIR TURNO DE CAJA
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* QUICK PRODUCT CREATION MODAL */}
      {/* ---------------------------------------------------- */}
      {showProductModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <span>✨</span>
                <span>Crear Producto Rápido</span>
              </h3>
              <button onClick={() => setShowProductModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const fd = new FormData(e.target);
                const payload = {
                  name: fd.get("name"),
                  price: parseFloat(fd.get("price")),
                  barcode: fd.get("barcode") || undefined,
                  category_id: fd.get("category_id") ? Number(fd.get("category_id")) : undefined,
                  tax_rate: parseFloat(fd.get("tax_rate") || 13),
                  unit: fd.get("unit") || "un",
                  stock: parseFloat(fd.get("stock") || 100),
                  business_type: config.business_type
                };

                fetch("/api/products", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(payload)
                }).then(r => r.json()).then(d => {
                  if (d.ok) {
                    playSound("success");
                    loadProducts(config.business_type);
                    setShowProductModal(false);
                  } else {
                    alert(d.error);
                  }
                });
              }}
              className="space-y-3 text-xs"
            >
              <div>
                <label className="block text-slate-400 mb-1">Nombre del Producto / Servicio:</label>
                <input required name="name" className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white" placeholder="Ej: Café Frío Moka 500ml" />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-slate-400 mb-1">Precio de Venta (₡):</label>
                  <input required type="number" name="price" className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono" placeholder="1500" />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Código de Barras:</label>
                  <input name="barcode" className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono" placeholder="Auto o Escanear" />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-slate-400 mb-1">Categoría:</label>
                  <select name="category_id" className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-white">
                    {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Unidad:</label>
                  <select name="unit" className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-white">
                    <option value="un">Unidad (un)</option>
                    <option value="kg">Kilos (kg)</option>
                    <option value="serv">Servicio (serv)</option>
                  </select>
                </div>
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <button type="button" onClick={() => setShowProductModal(false)} className="px-4 py-2 text-slate-400">Cancelar</button>
                <button type="submit" className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg shadow">Guardar Producto</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* AI CASHIER COPILOT DRAWER / ASSISTANT */}
      {/* ---------------------------------------------------- */}
      {showAiDrawer && (
        <div className="fixed inset-y-0 right-0 w-full sm:w-96 z-50 bg-slate-900 border-l border-slate-800 shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
          {/* Header */}
          <div className="p-3 border-b border-slate-800 flex items-center justify-between bg-slate-950">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-gradient-to-tr from-indigo-500 to-purple-600 flex items-center justify-center text-sm shadow">
                ✨
              </div>
              <div>
                <h3 className="font-bold text-xs text-white">Aura POS AI Copilot</h3>
                <p className="text-[10px] text-slate-400">Gemini 3.1 Flash • Control por Voz y Texto</p>
              </div>
            </div>
            <button onClick={() => setShowAiDrawer(false)} className="text-slate-400 hover:text-white p-1">✕</button>
          </div>

          {/* Quick Command Chips */}
          <div className="p-2.5 bg-slate-950/60 border-b border-slate-800/80 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {[
              "Agrega 2 cocacolas de 2.5L",
              "Pon 1 pizza margarita",
              "Aplica 10% de descuento",
              "Crea Donas a 1200 y agrega 2",
              "Pagar en efectivo con 10000"
            ].map((chip, idx) => (
              <button
                key={idx}
                onClick={() => handleSendAiPrompt(chip)}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-full text-[11px] whitespace-nowrap shrink-0 border border-slate-700/60 transition"
              >
                {chip}
              </button>
            ))}
          </div>

          {/* Messages Feed */}
          <div className="flex-1 overflow-y-auto p-3 space-y-3">
            {aiMessages.map((msg, i) => (
              <div
                key={i}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-3 py-2 text-xs leading-relaxed ${msg.role === 'user' ? 'bg-indigo-600 text-white rounded-tr-none' : 'bg-slate-800 text-slate-200 rounded-tl-none border border-slate-700/60'}`}
                >
                  <p className="whitespace-pre-line">{msg.text}</p>
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="mt-2 pt-1.5 border-t border-slate-700/70 text-[10px] text-emerald-300 space-y-0.5">
                      {msg.toolCalls.map((tc, j) => (
                        <div key={j}>⚡ Acción ejecutada: <b className="font-mono">{tc.tool}</b></div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
            {aiLoading && (
              <div className="flex items-center gap-2 text-xs text-indigo-400">
                <div className="w-3 h-3 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin"></div>
                <span>Aura AI está procesando el pedido...</span>
              </div>
            )}
          </div>

          {/* Input Box with Voice Mic Button */}
          <div className="p-3 bg-slate-950 border-t border-slate-800">
            <form
              onSubmit={(e) => { e.preventDefault(); handleSendAiPrompt(); }}
              className="flex items-center gap-2"
            >
              <button
                type="button"
                onClick={toggleSpeechRecognition}
                className={`w-9 h-9 rounded-xl flex items-center justify-center transition shrink-0 ${isListening ? 'bg-rose-500 text-white animate-pulse' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
                title="Hablar por micrófono (Voz)"
              >
                {isListening ? '🎙️' : '🎤'}
              </button>
              <input
                type="text"
                value={aiPrompt}
                onChange={(e) => setAiPrompt(e.target.value)}
                placeholder={isListening ? "Escuchando tu voz..." : "Escribe tu orden o comando..."}
                className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                disabled={aiLoading || !aiPrompt.trim()}
                className="w-9 h-9 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-xl flex items-center justify-center text-xs font-bold shrink-0 shadow"
              >
                ➤
              </button>
            </form>
            <div className="text-[10px] text-slate-500 text-center mt-1.5">
              Puedes decir: "Agrega 3 cocacolas y 2 hamburguesas sin cebolla"
            </div>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* SAAS MULTI-TENANT AUTH & REGISTRATION MODAL */}
      {/* ---------------------------------------------------- */}
      {showAuthModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col">
            {/* Modal Header */}
            <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-950">
              <div className="flex items-center gap-2">
                <span className="text-xl">🚀</span>
                <div>
                  <h3 className="font-bold text-sm text-white">
                    {authMode === "register" ? "Crear Nuevo Negocio (Base de Datos Propia)" : "Iniciar Sesión en Tu Comercio"}
                  </h3>
                  <p className="text-[11px] text-slate-400">AuraFlow POS Multi-Tenant SaaS</p>
                </div>
              </div>
              <button onClick={() => setShowAuthModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            {/* Tabs switcher: Iniciar Sesión / Registrar Negocio */}
            <div className="flex border-b border-slate-800 bg-slate-900/60 text-xs">
              <button
                type="button"
                onClick={() => setAuthMode("register")}
                className={`flex-1 py-3 font-bold border-b-2 transition ${authMode === "register" ? "border-indigo-500 text-indigo-400 bg-indigo-500/10" : "border-transparent text-slate-400 hover:text-white"}`}
              >
                ✨ Registrar Nuevo Negocio
              </button>
              <button
                type="button"
                onClick={() => setAuthMode("login")}
                className={`flex-1 py-3 font-bold border-b-2 transition ${authMode === "login" ? "border-indigo-500 text-indigo-400 bg-indigo-500/10" : "border-transparent text-slate-400 hover:text-white"}`}
              >
                🔐 Iniciar Sesión
              </button>
            </div>

            {/* Form */}
            {authMode === "register" ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const fd = new FormData(e.target);
                  handleRegisterTenant({
                    business_name: fd.get("business_name"),
                    business_type: fd.get("business_type"),
                    email: fd.get("email"),
                    password: fd.get("password")
                  });
                }}
                className="p-5 space-y-3.5 text-xs"
              >
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Nombre de tu Negocio / Comercio:</label>
                  <input required name="business_name" className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" placeholder="Ej: Mini Súper El Ahorro / Pizzería Roma" />
                </div>

                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Rubro / Tipo de Comercio:</label>
                  <select name="business_type" className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white">
                    <option value="supermarket">🛒 Supermercado / Mini-Súper / Abarrotes</option>
                    <option value="restaurant">🍽️ Restaurante / Cafetería / Bar</option>
                    <option value="retail">👗 Tienda Retail / Ropa / Zapatería</option>
                    <option value="services">🔧 Taller / Servicios / Reparaciones</option>
                  </select>
                  <p className="text-[10px] text-slate-500 mt-1">El sistema adaptará automáticamente el plano de mesas, escáner y catálogo inicial.</p>
                </div>

                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Correo Electrónico del Administrador:</label>
                  <input required type="email" name="email" className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" placeholder="admin@minegocio.com" />
                </div>

                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Contraseña:</label>
                  <input required type="password" name="password" className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" placeholder="••••••••" />
                </div>

                <div className="p-3 bg-indigo-950/30 border border-indigo-500/20 rounded-xl text-[11px] text-indigo-300">
                  🔒 <b>Aislamiento Total:</b> Se creará un archivo de base de datos único exclusivo para tu local en el servidor con tu inventario y ventas protegidas.
                </div>

                <button
                  type="submit"
                  className="w-full py-3 bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-600 hover:to-purple-700 text-white font-bold rounded-xl shadow-lg shadow-indigo-500/20 text-xs transition"
                >
                  🚀 CREAR MI NEGOCIO Y BASE DE DATOS
                </button>
              </form>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const fd = new FormData(e.target);
                  handleLoginTenant({
                    email: fd.get("email"),
                    password: fd.get("password")
                  });
                }}
                className="p-5 space-y-4 text-xs"
              >
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Correo Electrónico:</label>
                  <input required type="email" name="email" className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" placeholder="admin@minegocio.com" />
                </div>

                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Contraseña:</label>
                  <input required type="password" name="password" className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white" placeholder="••••••••" />
                </div>

                <button
                  type="submit"
                  className="w-full py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-lg shadow-indigo-600/20 text-xs transition"
                >
                  ENTRAR A MI COMERCIO
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* CAMERA BARCODE SCANNER MODAL */}
      {/* ---------------------------------------------------- */}
      {showScannerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-2xl flex flex-col items-center">
            <div className="w-full flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <span className="text-lg">📷</span>
                <span className="font-bold text-xs text-white">Escáner de Código con Cámara</span>
              </div>
              <button onClick={stopCameraScanner} className="text-slate-400 hover:text-white font-bold p-1">✕</button>
            </div>

            {/* Video Viewfinder */}
            <div className="relative w-full h-64 bg-black rounded-xl overflow-hidden border border-slate-700 flex items-center justify-center">
              <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover"></video>
              {/* Laser scanning line effect */}
              <div className="absolute inset-x-4 top-1/2 h-0.5 bg-rose-500 shadow-[0_0_8px_#f43f5e] animate-pulse pointer-events-none"></div>
              <div className="absolute inset-8 border-2 border-dashed border-indigo-400/60 rounded-xl pointer-events-none"></div>
            </div>

            <p className="text-[11px] text-slate-400 text-center mt-3">
              Apunta la cámara del móvil o tablet al código de barras del producto.
            </p>

            {/* Manual code fallback */}
            <div className="w-full mt-3 pt-3 border-t border-slate-800">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const code = e.target.manualCode.value.trim();
                  if (code) {
                    handleBarcodeScanned(code);
                    stopCameraScanner();
                  }
                }}
                className="flex gap-2"
              >
                <input
                  name="manualCode"
                  placeholder="O escribe el código..."
                  className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                />
                <button type="submit" className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold">
                  OK
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------- */}
      {/* DIGITAL MENU QR MODAL FOR CUSTOMERS */}
      {/* ---------------------------------------------------- */}
      {showQrModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl flex flex-col items-center text-center">
            <div className="w-full flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <span className="text-xl">📲</span>
                <span className="font-bold text-sm text-white">Menú & Catálogo Digital</span>
              </div>
              <button onClick={() => setShowQrModal(false)} className="text-slate-400 hover:text-white font-bold p-1">✕</button>
            </div>

            <div className="bg-white p-4 rounded-2xl shadow-xl mb-4">
              <img
                src={`https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=4&data=${encodeURIComponent(qrModalUrl)}`}
                alt="QR Menú Digital"
                className="w-48 h-48 block mx-auto"
              />
            </div>

            <p className="text-xs font-semibold text-slate-200 mb-1">
              {config.business_name}
            </p>
            <p className="text-[11px] text-slate-400 mb-4">
              Tus clientes pueden escanear este QR en las mesas o vitrina para ver los precios y platos en vivo desde su teléfono.
            </p>

            <div className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2 text-xs font-mono text-slate-300 break-all mb-4 text-left select-all">
              {qrModalUrl}
            </div>

            <div className="w-full grid grid-cols-2 gap-2">
              <button
                onClick={() => {
                  navigator.clipboard.writeText(qrModalUrl);
                  alert("¡Enlace copiado al portapapeles!");
                }}
                className="py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold rounded-xl transition"
              >
                📋 Copiar Link
              </button>
              <button
                onClick={() => window.open(qrModalUrl, "_blank")}
                className="py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl transition shadow"
              >
                ↗ Abrir Menú
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(<App />);
