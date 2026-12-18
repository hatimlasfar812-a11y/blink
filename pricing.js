/* =====================================================
   BLINK - pricing.js
   يعرض للزبون رسم التوصيل الحقيقي للمطعم (نفس منطق الـ Worker)
   حتى لا يختلف المجموع المعروض عن المجموع المحسوب في الخادم.
   ملاحظة: القيمة هنا للعرض فقط؛ الخادم هو الذي يحسب السعر النهائي.
===================================================== */
import { db } from "./firebase.js";
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/12.0.0/firebase-firestore.js";
import { fetchShared } from "./data-cache.js";
import { getVendors, setDeliveryFeeOverride, DEFAULT_DELIVERY_FEE } from "./cart.js";

const MAX_FEE = 100; // نفس سقف الـ Worker

function toNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(typeof v === "string" ? v.replace(",", ".") : v);
  return Number.isFinite(n) ? n : null;
}

// نفس منطق restaurantDeliveryFee في worker.js (وضع "restaurant")
export function restaurantDeliveryFee(restaurant) {
  if (!restaurant) return DEFAULT_DELIVERY_FEE;
  if (restaurant.freeDelivery === true) return 0;
  const raw = restaurant.deliveryFee;
  if (typeof raw === "string" && raw.trim().toLowerCase() === "free") return 0;
  const n = toNum(raw);
  if (n !== null && n >= 0 && n <= MAX_FEE) return Math.round(n * 100) / 100;
  return DEFAULT_DELIVERY_FEE;
}

/** يجلب مطعم السلة ويضبط رسم التوصيل المعروض. يعيد الرسم أو null عند الفشل. */
export async function syncDeliveryFee() {
  const vendors = getVendors();
  if (vendors.length !== 1 || !vendors[0].id) return null;
  const id = vendors[0].id;
  try {
    const data = await fetchShared("restaurant:" + id, async () => {
      const snap = await getDoc(doc(db, "restaurants", id));
      return snap.exists() ? snap.data() : null;
    });
    if (!data) return null;
    const fee = restaurantDeliveryFee(data);
    setDeliveryFeeOverride(fee);
    return fee;
  } catch (err) {
    console.warn("Delivery fee sync failed:", err);
    return null;
  }
}
