import {
  fetchHypermarkets,
  resolveStoreConfig,
  escapeHtml,
  normalizeText,
  safeImageUrl,
  PLACEHOLDER_IMG,
  refreshIcons
} from "./hypermarket-core.js";
import { getCartCount, CART_EVENT } from "./cart.js";

const $ = (id) => document.getElementById(id);

const grid = $("storesGrid");
const searchInput = $("searchInput");
const countInfo = $("countInfo");

let stores = [];

/* =========================================
   HEADER : drawer, paramètres, adresse, panier
   (même comportement que index.html)
========================================= */
const drawer = $("sideDrawer");
const drawerOverlay = $("drawerOverlay");
const settingsModal = $("settingsModal");

function openDrawer() {
  drawer?.classList.add("open");
  drawerOverlay?.classList.remove("hidden");
}
function closeDrawer() {
  drawer?.classList.remove("open");
  drawerOverlay?.classList.add("hidden");
}
function closeSettings() {
  settingsModal?.classList.add("hidden");
}

$("menuToggleBtn")?.addEventListener("click", openDrawer);
$("closeDrawerBtn")?.addEventListener("click", closeDrawer);
drawerOverlay?.addEventListener("click", closeDrawer);

$("settingsBtn")?.addEventListener("click", () => {
  settingsModal?.classList.remove("hidden");
  setTimeout(refreshIcons, 60);
});
$("closeSettingsModal")?.addEventListener("click", closeSettings);
settingsModal?.addEventListener("click", (e) => {
  if (e.target === settingsModal) closeSettings();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeDrawer(); closeSettings(); }
});

function renderLocationBar() {
  const el = $("locationText");
  if (!el) return;
  let saved = "";
  try { saved = localStorage.getItem("selectedAddress") || ""; } catch (_) {}
  el.textContent = saved || "Choisir mon adresse";
}
renderLocationBar();
window.addEventListener("pageshow", (e) => { if (e.persisted) renderLocationBar(); });
window.addEventListener("storage", (e) => {
  if (e.key === "selectedAddress") renderLocationBar();
});

function updateCartBadge() {
  const badge = $("cartBadgeCount");
  if (!badge) return;
  let n = 0;
  try { n = getCartCount(); } catch (_) {}
  badge.textContent = n > 99 ? "99+" : String(n);
  badge.style.display = n > 0 ? "flex" : "none";
}
updateCartBadge();
window.addEventListener(CART_EVENT, updateCartBadge);
window.addEventListener("storage", updateCartBadge);

/* =========================================
   MAGASINS
========================================= */
const isStoreOpen = (h) =>
  h.isOpen !== false &&
  !["inactive", "disabled", "closed", "hidden"].includes(String(h.status || "").toLowerCase());

function formatDelivery(value) {
  const s = String(value ?? "").trim() || "30-50";
  return /[a-z]/i.test(s) ? s : `${s} min`;
}

function cardHtml(h) {
  const cfg = resolveStoreConfig(h);
  const href = cfg ? cfg.page : "carrefour.html";
  const name = h.name || "Carrefour Oujda";
  const place = [h.city, h.address].filter(Boolean).join(" · ") || "Oujda";
  const delivery = formatDelivery(h.deliveryTime);
  const open = isStoreOpen(h);
  const src = safeImageUrl(h.image);

  return `
    <a class="store-card${open ? "" : " is-closed"}" href="${escapeHtml(href)}">
      <div class="store-media">
        <img src="${escapeHtml(src || PLACEHOLDER_IMG)}" class="${src ? "" : "is-fallback"}" alt="${escapeHtml(name)}" loading="lazy">
        <span class="store-status"><i class="dot"></i>${open ? "Disponible" : "Fermé"}</span>
        <span class="store-time"><i data-lucide="clock"></i>${escapeHtml(delivery)}</span>
      </div>
      <div class="store-body">
        <div class="store-head">
          <h3>${escapeHtml(name)}</h3>
          <span class="store-type">Supermarché</span>
        </div>
        <p class="store-place"><i data-lucide="map-pin"></i><span>${escapeHtml(place)}</span></p>
        <div class="store-cta"><span>Voir les produits</span><i data-lucide="chevron-right"></i></div>
      </div>
    </a>`;
}

function emptyHtml(hasQuery) {
  return `
    <div class="gr-empty">
      <i data-lucide="store"></i>
      <strong>${hasQuery ? "Aucun résultat" : "Aucun supermarché disponible"}</strong>
      <span>${hasQuery ? "Essayez un autre nom de magasin ou de ville." : "Revenez un peu plus tard."}</span>
    </div>`;
}

function render() {
  if (!grid) return;
  const raw = searchInput ? searchInput.value : "";
  const q = normalizeText(raw);
  const list = stores.filter(
    (h) => !q || normalizeText(`${h.name} ${h.city} ${h.chain}`).includes(q)
  );

  if (countInfo) {
    countInfo.textContent = stores.length
      ? `${list.length} magasin${list.length > 1 ? "s" : ""}`
      : "";
  }

  grid.innerHTML = list.length ? list.map(cardHtml).join("") : emptyHtml(!!q);
  refreshIcons();
}

// Image absente ou cassée : logo par défaut, puis masquage si échec aussi
grid?.addEventListener("error", (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.fb === "1") { img.style.visibility = "hidden"; return; }
  img.dataset.fb = "1";
  img.classList.add("is-fallback");
  img.src = PLACEHOLDER_IMG;
}, true);

async function load() {
  if (grid) {
    grid.innerHTML = `
      <div class="store-skeleton"><div class="sk-img"></div><div class="sk-body"><div class="sk-line w60"></div><div class="sk-line w40"></div></div></div>
      <div class="store-skeleton"><div class="sk-img"></div><div class="sk-body"><div class="sk-line w60"></div><div class="sk-line w40"></div></div></div>`;
  }
  try {
    stores = await fetchHypermarkets();
  } catch (err) {
    console.error(err);
    stores = [{ name: "Carrefour Oujda", city: "Oujda", deliveryTime: "30-50" }];
  }
  render();
}

/* =========================================
   RECHERCHE
========================================= */
let timer;
searchInput?.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(render, 150);
});
searchInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    clearTimeout(timer);
    render();
    searchInput.blur();
  }
});
$("searchActionBtn")?.addEventListener("click", () => {
  clearTimeout(timer);
  render();
  searchInput?.blur();
});

refreshIcons();
load();