import { db, nowLocal, todayLocal } from "./db.js";

/* Fiyat upsert SQL'leri (eski prepared statement'ların yerine; `?` → db katmanında $n'e çevrilir) */
const UPSERT_PRICE =
  `INSERT INTO prices (symbol, asset_type, price, source, updated_at, currency) VALUES (?,?,?,?,?,?)
   ON CONFLICT (symbol, asset_type) DO UPDATE SET price=excluded.price, source=excluded.source, updated_at=excluded.updated_at, currency=excluded.currency`;
/* Piyasada sıfır/eksi fiyat yoktur — kaynaktan böyle bir değer gelirse "veri yok" demektir
   (TEFAS aracısı NAV'ı hesaplanmamış fonu price=0 ile döndürüyor). Kaydedilirse eski doğru
   fiyatın üstüne yazılır ve pozisyon −%100 görünür; reddedilince eski fiyat yerinde kalır. */
export const gecerliFiyat = (p: unknown): p is number => typeof p === "number" && Number.isFinite(p) && p > 0;

const UPSERT_HISTORY =
  `INSERT INTO price_history (symbol, asset_type, date, price, currency) VALUES (?,?,?,?,?)
   ON CONFLICT (symbol, asset_type, date) DO UPDATE SET price=excluded.price, currency=excluded.currency`;

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" };

/** "4.350,25" → 4350.25 */
function parseTr(v: unknown): number | null {
  if (typeof v === "number") return isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const n = parseFloat(v.replace(/\./g, "").replace(",", "."));
  return isFinite(n) ? n : null;
}

async function yahoo(sym: string): Promise<number | null> {
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`,
      { headers: UA },
    );
    if (!r.ok) return null;
    const j: any = await r.json();
    const p = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
    return gecerliFiyat(p) ? p : null;
  } catch {
    return null;
  }
}

/**
 * Yahoo'nun GÜNLÜK GEÇMİŞİ — `yahoo()` ile aynı uç, farkı yalnız `range`. Bu yüzden geriye
 * doldurma ayrı bir veri kaynağı/sözleşme getirmiyor: aynı format bozulursa iki fonksiyon
 * birlikte güncellenir.
 * `range`: "1d" (bugün), "1mo", "1y", "2y", "5y", "max". Kapanışı null olan günler (tatil,
 * yayınlanmamış bar) atlanır.
 */
export async function yahooHistory(sym: string, range = "1y"): Promise<{ date: string; price: number }[]> {
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${encodeURIComponent(range)}&interval=1d`,
      { headers: UA, signal: AbortSignal.timeout(30_000) },
    );
    if (!r.ok) return [];
    const j: any = await r.json();
    const res = j?.chart?.result?.[0];
    const ts: number[] = res?.timestamp ?? [];
    const close: (number | null)[] = res?.indicators?.quote?.[0]?.close ?? [];
    const out: { date: string; price: number }[] = [];
    for (let i = 0; i < ts.length; i++) {
      const c = close[i];
      if (!gecerliFiyat(c)) continue; // tatil / eksik bar / sıfır
      const d = new Date(ts[i] * 1000);
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      out.push({ date, price: c });
    }
    return out;
  } catch {
    return [];
  }
}

/** Sembolün Yahoo karşılığı. İKİ yerde gerekiyor (geçmiş fiyat + kurumsal olay); iki kopya
    olsaydı biri yeni bir varlık türünde sessizce ayrışırdı. */
export function yahooSymbol(assetType: string, symbol: string): string {
  switch (assetType) {
    case "BIST": return `${symbol}.IS`;
    case "KRIPTO": return `${symbol}-USD`;
    case "DOVIZ": return `${symbol}TRY=X`;
    default: return symbol; // ETF: doğrudan sembol
  }
}

/**
 * Faz 36 — KURUMSAL OLAYLAR. `yahooHistory` ile AYNI uç, tek farkı `events=div,split`.
 * Bu yüzden yeni bir veri kaynağı/sözleşmesi girmiyor: Yahoo formatı bozulursa üç fonksiyon
 * birlikte güncellenir.
 *
 * Ölçüldü (30 likit BIST sembolü): bedelsizler `splits` olarak GELİYOR — 11/30 sembolde son
 * 5 yılda en az bir olay var. Oranlar ondalıktır (ISCTR 249,99751:100), bu yüzden `splitRatio`
 * METNİ ayrıştırılmaz, ham `numerator`/`denominator` kullanılır.
 *
 * Temettü tutarı BRÜTTÜR (stopaj düşülmemiş) — arayüz bunu açıkça yazar ve tutarı
 * düzenlenebilir bırakır; burada bir stopaj oranı VARSAYILMAZ (oran değişir, yanlış bir
 * netleştirme sessiz bir hata olurdu).
 */
export async function yahooEvents(sym: string, range = "5y"): Promise<
  { date: string; kind: "bolunme" | "temettu"; value: number }[]
> {
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${encodeURIComponent(range)}&interval=1d&events=div%2Csplit`,
      { headers: UA, signal: AbortSignal.timeout(30_000) },
    );
    if (!r.ok) return []; // 404: sembol değişmiş/kotasyondan çıkmış — sessizce geç
    const ev: any = (await r.json())?.chart?.result?.[0]?.events ?? {};
    const out: { date: string; kind: "bolunme" | "temettu"; value: number }[] = [];
    const day = (ts: number) => {
      const d = new Date(ts * 1000);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    for (const v of Object.values<any>(ev.splits ?? {})) {
      const ratio = Number(v?.numerator) / Number(v?.denominator);
      if (isFinite(ratio) && ratio > 0) out.push({ date: day(v.date), kind: "bolunme", value: ratio });
    }
    for (const v of Object.values<any>(ev.dividends ?? {})) {
      const amt = Number(v?.amount);
      if (isFinite(amt) && amt > 0) out.push({ date: day(v.date), kind: "temettu", value: amt });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Tutulan sembollerin kurumsal olaylarını `corporate_actions`'a yazar (Faz 36).
 * FON/ALTIN kapsam dışı: fonlar bölünmez, TEFAS zaten NAV'a yansıtır.
 * Upsert olduğundan idempotent — günlük cron aynı olayı tekrar yazmaz, düzeltme gelirse ezer.
 */
export async function refreshCorporateActions(range = "5y"): Promise<{ symbol: string; events: number }[]> {
  const held = await db.all<{ asset_type: string; symbol: string; currency: string }>(
    "SELECT DISTINCT asset_type, symbol, currency FROM trades WHERE asset_type IN ('BIST','ETF')",
  );
  const out: { symbol: string; events: number }[] = [];
  for (const h of held) {
    const evs = await yahooEvents(yahooSymbol(h.asset_type, h.symbol), range);
    if (evs.length) {
      await db.tx(async (t) => {
        for (const e of evs) {
          await t.run(
            `INSERT INTO corporate_actions (symbol, asset_type, date, kind, value, currency) VALUES (?,?,?,?,?,?)
             ON CONFLICT (symbol, asset_type, date, kind) DO UPDATE SET value=excluded.value, currency=excluded.currency`,
            h.symbol, h.asset_type, e.date, e.kind, e.value, h.currency,
          );
        }
      });
    }
    out.push({ symbol: `${h.asset_type}:${h.symbol}`, events: evs.length });
  }
  return out;
}

/**
 * Elde tutulan sembollerin GEÇMİŞ fiyatlarını `price_history`'ye doldurur (Faz 27).
 * Neden gerekti: fiyat geçmişi yalnız uygulama çalıştığı günden itibaren birikiyordu, yani
 * değer grafiği ve getiri karşılaştırması birkaç haftalıktı — "1Y" düğmesi anlamsızdı.
 *
 * KAPSAM DIŞI: `FON` (TEFAS'ın aracısı günde tek gün veriyor, 1 yıl ≈ 250 çağrı = kota) ve
 * `ALTIN` (truncgil yalnız anlık). Bu yüzden geriye doldurma portföy TOPLAMINI uzatmaz —
 * kapsam kuralı (`coveredOnly`) fon fiyatı bilinmeyen günleri zaten elemeye devam eder.
 * Uzayan şey tek tek SEMBOL serileri ve referans karşılaştırmasıdır.
 *
 * Para birimi mevcut kuralı izler: sembolün doğal birimi USD ise ham USD saklanır, TRY ise
 * O GÜNÜN kuruyla çevrilir (bugünkü kurla çevirmek geçmişi bugüne göre yeniden yazardı).
 */
export async function backfillPriceHistory(range = "2y"): Promise<{ symbol: string; asset_type: string; days: number }[]> {
  const held = await db.all<{ asset_type: string; symbol: string; currency: string }>(
    "SELECT DISTINCT asset_type, symbol, currency FROM trades WHERE asset_type IN ('BIST','ETF','KRIPTO','DOVIZ')",
  );
  const fx = new Map<string, number>();
  for (const p of await yahooHistory("USDTRY=X", range)) fx.set(p.date, p.price);

  const out: { symbol: string; asset_type: string; days: number }[] = [];
  for (const h of held) {
    const ysym = yahooSymbol(h.asset_type, h.symbol);
    const usdNative = (h.asset_type === "KRIPTO" || h.asset_type === "ETF") && h.currency !== "USD";
    const rows: [string, number][] = [];
    for (const p of await yahooHistory(ysym, range)) {
      let v = p.price;
      if (usdNative) { // USD gelen ama TRY saklanan (eski) sembol
        const rate = fx.get(p.date);
        if (rate == null) continue;
        v *= rate;
      }
      rows.push([p.date, v]);
    }
    if (rows.length) {
      await db.tx(async (t) => {
        for (const [date, price] of rows) await t.run(UPSERT_HISTORY, h.symbol, h.asset_type, date, price, h.currency);
      });
    }
    out.push({ symbol: h.symbol, asset_type: h.asset_type, days: rows.length });
  }
  return out;
}

/* TEFAS'ın resmi API'si bot korumasının (F5) arkasında — bkz. docs/PLAN.md. Bunun yerine
   RapidAPI üzerindeki resmi olmayan bir aracı kullanılıyor (opsiyonel, RAPIDAPI_KEY /
   RAPIDAPI_KEY_2 gerekir). `funds/historical` (tarih aralığı) yerine `funds/returns-by-date`
   (tek gün) kullanılıyor: historical, aralıktaki HER GÜN için ayrı satır döndüğünden bir
   fon türü tek başına 8500+ satır/35 sayfaya çıkıyordu. returns-by-date tek bir güne ait
   TÜM fon türlerini TEK istekte döner (tür başına ayrı istek gerekmez) ve
   lastBusinessDay=true ile hafta sonu/tatili otomatik son iş gününe çevirir. */
const TEFAS_HOST = "tefas-api.p.rapidapi.com";

async function fetchTefasSnapshot(neededCodes: Set<string>): Promise<Map<string, number>> {
  /* iki anahtar da tanımlıysa: birinci kota/hız sınırına takılırsa (429) istek ikinciyle tekrar denenir */
  const keys = [process.env.RAPIDAPI_KEY, process.env.RAPIDAPI_KEY_2].filter((k): k is string => !!k);
  const map = new Map<string, number>();
  if (!keys.length || !neededCodes.size) return map;

  const fmt = (d: Date) => `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`;
  const today = fmt(new Date());
  const url = `https://${TEFAS_HOST}/api/v1/funds/returns-by-date?date=${today}&lastBusinessDay=true`;

  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    try {
      const r = await fetch(url, { headers: { "x-rapidapi-host": TEFAS_HOST, "x-rapidapi-key": keys[keyIndex] } });
      if (r.status === 429) {
        console.error(`[prices] TEFAS anahtarı kota/hız sınırına takıldı${keyIndex + 1 < keys.length ? ", ikinci anahtara geçiliyor" : ", başka anahtar yok"}.`);
        continue;
      }
      if (!r.ok) { console.error(`[prices] TEFAS returns-by-date HTTP=${r.status}`); break; }
      const j: any = await r.json();
      const groups: { fund_type?: string; funds?: { fund_code?: string; price?: number }[] }[] = j?.data ?? [];
      const sifir: string[] = [];
      groups.forEach((g) => (g.funds ?? []).forEach((f) => {
        if (!f.fund_code) return;
        if (gecerliFiyat(f.price)) map.set(f.fund_code, f.price);
        else if (neededCodes.has(f.fund_code)) sifir.push(f.fund_code);
      }));
      console.error(`[prices] TEFAS returns-by-date: ${groups.length} tür, toplam ${map.size} fon fiyatı; aranan ${[...neededCodes].filter((c) => map.has(c)).length}/${neededCodes.size} bulundu.`);
      if (sifir.length) console.error(`[prices] TEFAS geçersiz (0/boş) fiyat döndü, eski fiyat korunuyor: ${sifir.join(", ")}`);
      break;
    } catch (e) {
      console.error("[prices] TEFAS returns-by-date hata:", e);
      break;
    }
  }
  return map;
}

/** GRAM, CEYREK, YARIM, TAM, ONS, GUMUS → TRY satış fiyatı */
async function gold(sym: string): Promise<number | null> {
  try {
    const r = await fetch("https://finans.truncgil.com/today.json", { headers: UA });
    if (!r.ok) return null;
    const j: any = await r.json();
    const map: Record<string, string[]> = {
      GRAM: ["gram-altin", "GRA", "Gram Altın"],
      CEYREK: ["ceyrek-altin", "CEY", "Çeyrek Altın"],
      YARIM: ["yarim-altin", "YAR", "Yarım Altın"],
      TAM: ["tam-altin", "TAM", "Tam Altın"],
      ONS: ["ons", "ONS", "Ons"],
      GUMUS: ["gumus", "GUM", "Gümüş"],
    };
    for (const key of map[sym] ?? [sym]) {
      const e = j[key];
      if (!e) continue;
      const p = parseTr(e["Satış"] ?? e["Satis"] ?? e.selling ?? e.Selling);
      if (p) return p;
    }
    return null;
  } catch {
    return null;
  }
}

/* Fiyatı sembolün DOĞAL (native) para biriminde döndürür: KRIPTO/ETF için işlem birimi USD ise
   ham USD (× yapılmaz), TRY ise (eski davranış) × usdTry. Diğer türler her zaman TRY. */
async function fetchPrice(assetType: string, symbol: string, usdTry: number | null, currency: string): Promise<number | null> {
  switch (assetType) {
    case "BIST":
      return yahoo(`${symbol}.IS`);
    case "DOVIZ":
      return symbol === "USD" && usdTry ? usdTry : yahoo(`${symbol}TRY=X`);
    case "KRIPTO": {
      const usd = await yahoo(`${symbol}-USD`);
      if (usd == null) return null;
      return currency === "USD" ? usd : usdTry ? usd * usdTry : null;
    }
    case "ETF": {
      /* ABD/global borsada işlem gören ETF/hisse (VOO, QQQ, AAPL...) — Yahoo sembolü ek son ek istemez */
      const usd = await yahoo(symbol);
      if (usd == null) return null;
      return currency === "USD" ? usd : usdTry ? usd * usdTry : null;
    }
    /* FON burada değil: refreshAll() içinde ayrıca, günde bir kez toplu çekilir (bkz. fetchTefasSnapshot) */
    case "ALTIN":
      return gold(symbol);
    default:
      return null;
  }
}

export type RefreshResult = { symbol: string; asset_type: string; ok: boolean; price?: number };

export async function refreshAll(): Promise<RefreshResult[]> {
  const held = await db.all<{ asset_type: string; symbol: string; currency: string }>(
    "SELECT DISTINCT asset_type, symbol, currency FROM trades",
  );
  const now = nowLocal();
  const today = todayLocal();

  /* Görüntü para birimi çevrimi için USD/TRY kuru her koşulda saklanır — portföyde hiç varlık
     olmasa bile net varlık (nakit) USD'ye çevrilebilsin diye holding kontrolünden ÖNCE. */
  const usdTry = await yahoo("USDTRY=X");
  if (usdTry != null) {
    await db.run("INSERT INTO settings (key,value) VALUES ('fx_usd_try',?) ON CONFLICT (key) DO UPDATE SET value=excluded.value", String(usdTry));
  }
  if (!held.length) return [];

  /* TEFAS NAV'ı günde bir hesaplandığından fetchTefasSnapshot() da günde bir kez ÇEKİLİR
     (RapidAPI ücretsiz kotasını korumak için) — tefas_last_fetch bugüne eşitse atlanır.
     "Bugün bitti" kararı TUTTUĞUMUZ her fonun geçerli fiyatı geldiğinde verilir: aracı NAV'ı
     henüz hesaplanmamış fonu yanıtta price=0 ile döndürüyor (KLU/TP2/TLY, 2026-12), yanıtın
     geri kalanı dolu olduğu için eskiden gün "başarılı" işaretleniyor ve o fonlar bir gün
     geride kalıyordu. Eksik varsa gelenler yazılır, gün açık kalır ve aşağıdaki geri-çekilmeyle
     SAATTE BİR yeniden denenir — ama günde en çok TEFAS_MAX_DENEME tur: hiç gelmeyecek bir
     fon (kapanmış, yanlış kod) her gün 24 isteği boşa yakmasın. */
  const ayar = async (key: string) => (await db.get<{ value: string }>("SELECT value FROM settings WHERE key=?", key))?.value;
  const ayarYaz = (key: string, value: string) =>
    db.run("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value=excluded.value", key, value);
  const lastFetch = await ayar("tefas_last_fetch");
  const lastAttempt = Number((await ayar("tefas_last_attempt")) ?? 0);
  const heldFon = held.filter((h) => h.asset_type === "FON");
  const neededCodes = new Set(heldFon.map((h) => h.symbol));
  const alreadySucceededToday = lastFetch === today;
  /* Başarısız ya da eksik deneme tefas_last_fetch'i işaretlemez; geri-çekilme: son denemeden
     sonra 1 saat bekle. Böylece geç yayınlanan NAV / geçici hata için gün içinde saatte bir
     tekrar denenir, ama her cron turunda (30 dk) hammering yapılmaz. */
  const TEFAS_RETRY_BACKOFF_MS = 60 * 60_000;
  const TEFAS_MAX_DENEME = 12;
  const recentlyAttempted = Date.now() - lastAttempt < TEFAS_RETRY_BACKOFF_MS;
  const shouldTryTefas = heldFon.length > 0 && !alreadySucceededToday && !recentlyAttempted;
  const tefasMap = shouldTryTefas ? await fetchTefasSnapshot(neededCodes) : null;
  if (shouldTryTefas) {
    /* denemeyi (başarı/başarısızlık fark etmez) işaretle — geri-çekilme bundan sayılır */
    await ayarYaz("tefas_last_attempt", String(Date.now()));
    /* "<gün>:<tur>" — gün değişince sayaç kendiliğinden sıfırlanır */
    const [denemeGunu, denemeSayisi] = ((await ayar("tefas_deneme")) ?? "").split(":");
    const deneme = (denemeGunu === today ? Number(denemeSayisi) || 0 : 0) + 1;
    await ayarYaz("tefas_deneme", `${today}:${deneme}`);
    const eksik = [...neededCodes].filter((c) => !tefasMap?.has(c));
    const gunBitti = eksik.length === 0 || deneme >= TEFAS_MAX_DENEME;
    if (eksik.length) {
      console.error(
        `[prices] TEFAS: ${eksik.length} fonun bugünkü fiyatı yok (${eksik.join(", ")}) — ` +
          (gunBitti ? `günlük ${TEFAS_MAX_DENEME} deneme doldu, yarın yeniden.` : `deneme ${deneme}/${TEFAS_MAX_DENEME}, 1 saat sonra yeniden.`),
      );
    }
    if (tefasMap && tefasMap.size > 0) {
      /* yanıtta görülen TÜM fonlar (bedavaya gelen yan veri) saklanır, sadece tuttuklarımız
         değil — aynı gün yeni bir fon eklenirse fiyatı zaten hazır olabilir. */
      await db.tx(async (t) => {
        if (gunBitti) {
          await t.run("INSERT INTO settings (key,value) VALUES ('tefas_last_fetch',?) ON CONFLICT (key) DO UPDATE SET value=excluded.value", today);
        }
        for (const [code, price] of tefasMap) {
          await t.run(UPSERT_PRICE, code, "FON", price, "auto", now, "TRY"); // TEFAS NAV her zaman TRY
          await t.run(UPSERT_HISTORY, code, "FON", today, price, "TRY");
        }
      });
    } else if (gunBitti) {
      /* tavan doldu ve yanıt boş: bugün için vazgeç (resmî tatil — NAV yayınlanmaz) */
      await ayarYaz("tefas_last_fetch", today);
    }
  }

  const out: RefreshResult[] = [];
  for (const h of held) {
    let p: number | null;
    if (h.asset_type === "FON") {
      /* başarı FON BAŞINA: bugün (bu çağrıda ya da önceki bir turda) fiyatı gelmiş mi? Önceki
         günden kalan bayat fiyatı "başarılı" gibi göstermek yanıltıcı olur — diğer türlerle
         tutarlı şekilde ok:false. Kısmi turda gelen fonlar ok, gelmeyenler değil. */
      const existing = await db.get<{ price: number; updated_at: string }>(
        "SELECT price, updated_at FROM prices WHERE symbol=? AND asset_type='FON'", h.symbol,
      );
      const bugun = existing != null && String(existing.updated_at).startsWith(today);
      out.push({ symbol: h.symbol, asset_type: h.asset_type, ok: bugun, price: bugun ? existing.price : undefined });
      continue;
    } else {
      p = await fetchPrice(h.asset_type, h.symbol, usdTry, h.currency);
    }
    if (p != null) {
      await db.run(UPSERT_PRICE, h.symbol, h.asset_type, p, "auto", now, h.currency);
      await db.run(UPSERT_HISTORY, h.symbol, h.asset_type, today, p, h.currency);
    }
    out.push({ symbol: h.symbol, asset_type: h.asset_type, ok: p != null, price: p ?? undefined });
  }
  return out;
}

/* ————— FAZ 37: ŞİRKET TAKVİMİ (bilanço tarihleri) —————

   Yahoo'nun `chart` ucu bilanço tarihi VERMİYOR (`events=earn` BIST'te boş döner — ölçüldü,
   CLAUDE.md'de de yazılıydı). Veren uç `quoteSummary/calendarEvents`, ama o **crumb** istiyor:
   çerez al → `/v1/test/getcrumb` ile jeton al → her sorguya `&crumb=` ekle. Bu, projeye giren
   TEK yeni kırılganlıktır ve bilinçli kabul edildi: alternatifi KAP'tı, o da POST sorgu ucunu
   bot korumasıyla kapatmış durumda (ölçüldü: Render'ın çıkabildiği bir yol değil, bağlantı hiç
   kurulmuyor) ve HTML kazımak gerekirdi. Crumb bozulursa kaybedilen şey yalnız bilanço
   tarihleri olur — takvimin defter tarafı ve makro tarihleri (elle bakımlı, bkz. makro.ts)
   etkilenmez. Best-effort: hata sessizce boş döner, üst kat çağrıyı atlar.

   TAHMİN BAYRAĞI AKTARILIR, GİZLENMEZ: Yahoo `isEarningsDateEstimate` ile tarihin duyurulmuş
   mu yoksa geçen yılın tarihinden mi türetildiğini söylüyor. Ölçüldü (22 Eylül 2026): THYAO ve
   GARAN duyurulmuş (false), ASELS ve BIMAS tahmin (true). Bayrağı düşürüp hepsini aynı biçimde
   yazmak, uydurulmuş bir tarihi kesin göstermek olurdu. */

let crumbCache: { crumb: string; cookie: string; at: number } | null = null;

/** Çerez + crumb ikilisi (1 saat önbellekli — her sembolde yeniden el sıkışmak gereksiz istek). */
async function yahooCrumb(): Promise<{ crumb: string; cookie: string } | null> {
  if (crumbCache && Date.now() - crumbCache.at < 3_600_000) return crumbCache;
  try {
    /* Çerez adımı: 404 dönmesi NORMAL — istenen şey gövde değil `set-cookie` başlığı. */
    const r1 = await fetch("https://fc.yahoo.com", { headers: UA, signal: AbortSignal.timeout(15_000) });
    const cookie = (r1.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const r2 = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
      headers: cookie ? { ...UA, cookie } : UA,
      signal: AbortSignal.timeout(15_000),
    });
    if (!r2.ok) return null;
    const crumb = (await r2.text()).trim();
    if (!crumb || crumb.length > 64) return null; // HTML/hata sayfası geldiyse jeton değildir
    crumbCache = { crumb, cookie, at: Date.now() };
    return crumbCache;
  } catch {
    return null;
  }
}

/** Sembolün sıradaki bilanço tarihi (+ tarihin tahmini mi olduğu). Yoksa null. */
export async function yahooEarnings(sym: string): Promise<{ date: string; tahmini: boolean } | null> {
  const c = await yahooCrumb();
  if (!c) return null;
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=calendarEvents&crumb=${encodeURIComponent(c.crumb)}`,
      { headers: c.cookie ? { ...UA, cookie: c.cookie } : UA, signal: AbortSignal.timeout(20_000) },
    );
    if (r.status === 401 || r.status === 403) { crumbCache = null; return null; } // jeton bayatladı
    if (!r.ok) return null;
    const e: any = (await r.json())?.quoteSummary?.result?.[0]?.calendarEvents?.earnings;
    const ts = Number(e?.earningsDate?.[0]?.raw);
    if (!isFinite(ts) || ts <= 0) return null;
    const d = new Date(ts * 1000);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return { date, tahmini: e?.isEarningsDateEstimate === true };
  } catch {
    return null;
  }
}

/**
 * Tutulan sembollerin bilanço tarihlerini `company_events`'e yazar.
 * Kapsam BIST + ETF: fon/altın/dövizin bilançosu yoktur, kripto zaten şirket değil.
 * Sembol başına TEK satır (upsert) — geçmiş bilanço tarihlerinin takvimde işi yok, tarih
 * değiştiğinde (duyuru gelince tahminin yerini alır) eskisi DURMASIN.
 */
export async function refreshCompanyEvents(): Promise<{ symbol: string; date: string; tahmini: boolean }[]> {
  const held = await db.all<{ asset_type: string; symbol: string }>(
    "SELECT DISTINCT asset_type, symbol FROM trades WHERE asset_type IN ('BIST','ETF')",
  );
  const out: { symbol: string; date: string; tahmini: boolean }[] = [];
  for (const h of held) {
    /* ETF'ler burada BEKLENEN biçimde 404 döner (bir endeks fonunun bilançosu yoktur) ve satır
       yazılmaz. Tür yine de kapsamda, çünkü `AssetType`'ta ayrı bir "yabancı hisse" yok:
       AAPL tutan kullanıcı onu ETF olarak giriyor ve ONUN bilanço tarihi geliyor. Bedeli
       gerçek ETF başına günde bir 404. */
    const e = await yahooEarnings(yahooSymbol(h.asset_type, h.symbol));
    if (!e) continue;
    await db.run(
      `INSERT INTO company_events (symbol, asset_type, kind, date, tahmini) VALUES (?,?,'bilanco',?,?)
       ON CONFLICT (symbol, asset_type, kind) DO UPDATE SET date=excluded.date, tahmini=excluded.tahmini`,
      h.symbol, h.asset_type, e.date, e.tahmini,
    );
    out.push({ symbol: h.symbol, ...e });
  }
  /* Geçmişte kalmış tarihler temizlenir: Yahoo bir sembol için tarih vermemeye başlarsa satır
     sonsuza dek eski tarihi göstermeye devam ederdi ve takvim geçmişte bir "yaklaşan bilanço"
     çizerdi. Silmek güvenli — sıradaki tarih her turda yeniden yazılıyor. */
  await db.run("DELETE FROM company_events WHERE date < ?", todayLocal());
  return out;
}
