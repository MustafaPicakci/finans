import "dotenv/config";
import pg from "pg";
import { ZARF, ZARF_DUZ } from "@finans/crypto/map";

/* Faz 5.0: SQLite (node:sqlite) → PostgreSQL geçişi. Veri modeli/davranış birebir korunur;
   yalnız taban değişir. Bağlantı DATABASE_URL env değişkeninden (bkz. .env.example). */
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL tanımlı değil (bkz. .env.example)");

/* Faz 5.5 (yayınlama): yönetilen Postgres (Neon vb.) SSL zorunlu kılar; yerel Docker Postgres
   (localhost) kılmaz. Localhost değilse SSL'i aç — rejectUnauthorized:false, sağlayıcının CA
   zincirinden bağımsız çalışsın (bağlantı yine şifreli). Yerel geliştirme değişmeden kalır. */
const isLocalDb = /@(localhost|127\.0\.0\.1|db)[:/]/.test(connectionString);
const pool = new pg.Pool({
  connectionString,
  ...(isLocalDb ? {} : { ssl: { rejectUnauthorized: false } }),
});

/* pg tarafında double precision/integer → JS number; ama pg büyük sayı tiplerini bazen string
   döndürür. Bu şemada para/oran double precision, id integer — hepsi güvenle number'a sığar,
   yine de int8/numeric ileride girerse diye parser'ı number'a sabitliyoruz. */
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => (v == null ? v : Number(v)));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => (v == null ? v : Number(v)));

/* Eski SQLite kodu `?` yer tutucu kullanıyordu; Postgres `$1,$2…` ister. Çağrı yerlerini
   olduğu gibi bırakabilmek için `?`'leri sırayla $n'e çeviriyoruz (SQL'lerde başka `?` yok). */
function toPg(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export type RunResult = { id?: number; changes: number };

/** Küçük async db yüzeyi — eski `db.prepare(sql).all/get/run(...)` yerine `db.all/get/run(sql, ...params)`. */
export const db = {
  all: async <T = any>(sql: string, ...params: unknown[]): Promise<T[]> =>
    (await pool.query(toPg(sql), params)).rows as T[],
  get: async <T = any>(sql: string, ...params: unknown[]): Promise<T | undefined> =>
    (await pool.query(toPg(sql), params)).rows[0] as T | undefined,
  /** INSERT/UPDATE/DELETE. INSERT'e `RETURNING id` eklersen dönen `id`'yi verir (lastInsertRowid yerine). */
  run: async (sql: string, ...params: unknown[]): Promise<RunResult> => {
    const r = await pool.query(toPg(sql), params);
    return { id: (r.rows[0] as { id?: number } | undefined)?.id, changes: r.rowCount ?? 0 };
  },
  /** Tek bağlantıda BEGIN/COMMIT (havuzda farklı bağlantılara düşmesin diye) — atomik yan etkiler için. */
  tx: async <T>(fn: (t: TxClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const t: TxClient = {
        run: async (sql, ...params) => {
          const r = await client.query(toPg(sql), params);
          return { id: (r.rows[0] as { id?: number } | undefined)?.id, changes: r.rowCount ?? 0 };
        },
        get: async (sql, ...params) => (await client.query(toPg(sql), params)).rows[0],
        all: async (sql, ...params) => (await client.query(toPg(sql), params)).rows,
      };
      const out = await fn(t);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  },
};

export type TxClient = {
  run: (sql: string, ...params: unknown[]) => Promise<RunResult>;
  get: <T = any>(sql: string, ...params: unknown[]) => Promise<T | undefined>;
  all: <T = any>(sql: string, ...params: unknown[]) => Promise<T[]>;
};

/* SQLite'ın datetime('now','localtime') / date('now','localtime') fonksiyonlarının yerine
   sunucu yerel saatini JS'te üretip parametre olarak geçiriyoruz (lehçe bağımsız + TZ net).
   Biçim SQLite ile birebir: 'YYYY-MM-DD HH:MM:SS' ve 'YYYY-MM-DD'. */
const pad = (n: number) => String(n).padStart(2, "0");
/** Zarfın BİÇİMİ doğrulanır, içeriği değil (sunucu aşama 6'da içeriği okuyamaz): düz metin
    zarf `p1:`+JSON, şifreli zarf `v1:iv:ct`. Çöp yazılıp satır okunamaz hâle gelmesin.
    `tavan` karakter sınırıdır: kayıt satırları için 20k bol; asistan mesajı/planı daha uzun
    olabilir (8.000 karakterlik bir yanıt + şifrelemenin base64 büyümesi). Sunucu içeriği
    okuyamadığından eskiden içerik üzerinde yaptığı uzunluk kırpması artık istemcide. */
export const zarfGecerli = (v: unknown, tavan = 20_000): boolean =>
  typeof v === "string" && v.length <= tavan && (/^p1:\{.*\}$/s.test(v) || /^v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/.test(v));

export function nowLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
export function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/* Faz 5.2 — çok-kiracılık: bu tablolar kullanıcıya özeldir (user_id ile scope'lanır).
   prices/price_history GLOBAL (piyasa verisi, herkes için aynı); settings global (fx/tefas),
   kullanıcı ayarları (horizon/cash_funds) user_settings'te. */
export const TENANT_TABLES = [
  "accounts", "recurring", "loans", "oneoffs", "trades", "cards", "card_txs", "categories", "transactions", "deposits", "recurring_realized", "statement_payments", "recurring_amounts", "portfolios", "account_entries", "transfers",
] as const;
/** settings tablosunda GLOBAL kalan anahtarlar (piyasa verisi); gerisi kullanıcıya özel (user_settings). */
export const GLOBAL_SETTING_KEYS = new Set(["fx_usd_try", "tefas_last_fetch", "tefas_last_attempt"]);

/* Şema — Postgres lehçesi. SQLite karşılığıyla birebir:
   INTEGER PK AUTOINCREMENT → integer GENERATED BY DEFAULT AS IDENTITY (taşımada açık id yazılabilsin),
   REAL → double precision (SQLite REAL = 8 bayt float; Postgres double precision de öyle — para hassasiyeti korunur),
   TEXT → text. CHECK/FK/ON CONFLICT deseni Postgres'te aynen çalışır. */
export async function initDb(): Promise<void> {
  await pool.query(`
/* kind (Faz 16): nakit cüzdanı ve aracı kurum da birer hesaptır — ATM'den çekilen ya da Midas'a
   atılan para böylece sistemden çıkmaz, virmanla yer değiştirir. last_recon_* = son mutabakat
   (kullanıcının "gerçek bakiye buydu" dediği an); fark 'duzeltme' hareketi olarak deftere yazılır. */
/* balance kolonu YOK (E2EE aşama 1a): bakiye = Σ account_entries, türetilir.
   Eski kurulumlarda kolon initDb sonunda DRIFT KONTROLÜNDEN GEÇEREK düşürülür.
   (Bu blok bir SQL şablon dizesi — yoruma backtick yazma, diziyi sonlandırır.) */
CREATE TABLE IF NOT EXISTS accounts (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'banka',
  last_recon_date text,
  last_recon_balance double precision
);
/* Faz 16 — virman: kendi hesapların arasındaki para hareketi. TEK kayıt, İKİ hareket satırı
   (kaynak −, hedef +) yazar; net varlığı ve gelir/gider defterini değiştirmez. Eskiden bu iki bacak birbirinden
   habersiz iki sahte transactions satırıydı — biri unutulunca bakiye kayardı ve defterde sahte
   gelir/gider görünürdü. Tek kayıt olduğu için artık yarım virman yazmak yapısal olarak imkânsız.
   Hesap silinirse virman da gider (bacakları anlamsız kalırdı); hareketler zaten CASCADE. */
CREATE TABLE IF NOT EXISTS transfers (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  date text NOT NULL,
  from_account_id integer NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  to_account_id integer NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount double precision NOT NULL CHECK (amount > 0),
  note text
);
/* Faz 9 — kimlik tutardan ayrıldı: tutar recurring_amounts zaman çizelgesinde yaşar.
   Eski DB'lerdeki amount kolonu initDb sonundaki in-place migration ile taşınıp düşürülür. */
CREATE TABLE IF NOT EXISTS recurring (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('income','expense')),
  name text NOT NULL,
  day integer NOT NULL CHECK (day BETWEEN 1 AND 31),
  from_month text,
  to_month text
);
CREATE TABLE IF NOT EXISTS loans (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  amount double precision NOT NULL,
  first_date text NOT NULL,
  total integer NOT NULL
);
CREATE TABLE IF NOT EXISTS oneoffs (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  date text NOT NULL,
  name text NOT NULL,
  amount double precision NOT NULL
);
CREATE TABLE IF NOT EXISTS trades (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  date text NOT NULL,
  asset_type text NOT NULL CHECK (asset_type IN ('BIST','FON','ALTIN','DOVIZ','KRIPTO','ETF')),
  symbol text NOT NULL,
  side text NOT NULL CHECK (side IN ('ALIŞ','SATIŞ','TEMETTÜ','BEDELSİZ')),
  qty double precision NOT NULL,
  price double precision NOT NULL,
  fee double precision NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'TRY'
);
/* Faz 11 — portföy grupları: kullanıcının varlıklarını mantıksal olarak ayırdığı kaplar
   ("Alfa Portföy", "Emeklilik", "Büyüme"). Gruplama İŞLEM düzeyindedir (trades.portfolio_id):
   aynı sembol iki portföyde ayrı pozisyon olarak durabilir (farklı kurum/strateji).
   Grupsuz işlemler NULL kalır ("Gruplanmamış"); portföy silinince işlemler kaybolmaz, NULL'a düşer. */
CREATE TABLE IF NOT EXISTS portfolios (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  note text
);
CREATE TABLE IF NOT EXISTS prices (
  symbol text NOT NULL,
  asset_type text NOT NULL,
  price double precision NOT NULL,
  source text NOT NULL DEFAULT 'manual',
  updated_at text NOT NULL,
  currency text NOT NULL DEFAULT 'TRY',
  PRIMARY KEY (symbol, asset_type)
);
CREATE TABLE IF NOT EXISTS cards (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  limit_amount double precision NOT NULL DEFAULT 0,
  statement_day integer NOT NULL CHECK (statement_day BETWEEN 1 AND 31),
  due_day integer NOT NULL CHECK (due_day BETWEEN 1 AND 31)
);
CREATE TABLE IF NOT EXISTS card_txs (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  card_id integer NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  date text NOT NULL,
  name text NOT NULL,
  amount double precision NOT NULL,
  installments integer NOT NULL DEFAULT 1 CHECK (installments >= 1)
);
CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value text NOT NULL
);
CREATE TABLE IF NOT EXISTS categories (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('income','expense')),
  color text
);
CREATE TABLE IF NOT EXISTS transactions (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  date text NOT NULL,
  name text NOT NULL,
  amount double precision NOT NULL,
  category_id integer REFERENCES categories(id) ON DELETE SET NULL,
  account_id integer REFERENCES accounts(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS price_history (
  symbol text NOT NULL,
  asset_type text NOT NULL,
  date text NOT NULL,
  price double precision NOT NULL,
  currency text NOT NULL DEFAULT 'TRY',
  PRIMARY KEY (symbol, asset_type, date)
);
/* Faz 36 — KURUMSAL OLAYLAR (bedelsiz + temettü). GLOBAL, tıpkı price_history gibi: bir
   şirketin bedelsizi herkes için aynıdır, kullanıcıya göre değişmez. Kaynak Yahoo'nun zaten
   çağırdığımız chart ucu (events=div,split) — yeni bir veri sözleşmesi girmiyor.
   kind: 'bolunme' (value = adet çarpanı, 2 = 1:1 bedelsiz) | 'temettu' (value = hisse başına
   BRÜT tutar). Oranlar ondalıktır (Türkiye'de bedelsiz yuvarlak değildir: 249,99751:100),
   bu yüzden double precision. BEDELLİ burada YOK: hiçbir makine okunur kaynak vermiyor ve
   zaten normal bir ALIŞ olarak kaydedilir (Faz 21 kararı).
   NOT: bu blok bir template literal'in içinde — yorumlara backtick YAZMA, string'i kapatır. */
CREATE TABLE IF NOT EXISTS corporate_actions (
  symbol text NOT NULL,
  asset_type text NOT NULL,
  date text NOT NULL,
  kind text NOT NULL,
  value double precision NOT NULL,
  currency text NOT NULL DEFAULT 'TRY',
  PRIMARY KEY (symbol, asset_type, date, kind)
);
/* Faz 37 — ŞİRKET TAKVİMİ (bilanço tarihleri). GLOBAL, corporate_actions ile aynı gerekçe:
   bir şirketin bilanço günü herkes için aynıdır. Sembol başına TEK satır (kind + sembol =
   anahtar), çünkü takvimin işi olan yalnız SIRADAKİ tarih — geçmiş bilanço tarihlerinin
   defterde bir karşılığı yok. Duyuru gelip tahminin yerini aldığında eski satır kalmasın.
   tahmini = Yahoo'nun isEarningsDateEstimate bayrağı: tarih duyurulmuş mu, geçen yıldan mı
   türetilmiş. Aktarılmak zorundadır — tahmini tarihi kesin göstermek sessiz bir yanlış olurdu.
   NOT: bu blok bir template literal'in içinde — yorumlara backtick YAZMA, string'i kapatır. */
CREATE TABLE IF NOT EXISTS company_events (
  symbol text NOT NULL,
  asset_type text NOT NULL,
  kind text NOT NULL,
  date text NOT NULL,
  tahmini boolean NOT NULL DEFAULT false,
  PRIMARY KEY (symbol, asset_type, kind)
);
/* Faz 27 — referans endeksler (BIST 100, S&P 500, NASDAQ, gram altın, USD/TRY).
   GLOBAL ve kullanıcıdan bağımsız; hepsi TL'ye çevrilmiş halde saklanır (bkz. benchmarks.ts).
   price_history'ye yazılmadı: AssetType kapalı bir birleşim ve TradeForm'un tür açılırını
   besliyor — oraya "ENDEKS" eklemek S&P 500'ü alınabilir bir varlık gibi gösterirdi. */
CREATE TABLE IF NOT EXISTS benchmark_history (
  key text NOT NULL,
  date text NOT NULL,
  price double precision NOT NULL,
  PRIMARY KEY (key, date)
);
/* Faz 7 — vadeli mevduat (TRY): basit faiz, yıllık oran, opsiyonel stopaj; açılışta bağlı hesaptan
   düşülebilir (account_id). user_id ikinci sorgudaki TENANT_TABLES döngüsüyle eklenir. */
CREATE TABLE IF NOT EXISTS deposits (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  principal double precision NOT NULL,
  rate double precision NOT NULL,
  open_date text NOT NULL,
  term_days integer NOT NULL CHECK (term_days >= 1),
  withholding double precision NOT NULL DEFAULT 0,
  account_id integer REFERENCES accounts(id) ON DELETE SET NULL
);
/* Faz 8 — düzenli kalemin (recurring) belirli bir ayının (ym) gerçekleştiğini işaretler; tahminde çift
   sayımı önler. tx_id/card_tx_id: "geri al"da üretilen kaydı de silmek için. user_id, diğer tenant
   tablolarındaki gibi ikinci sorgudaki TENANT_TABLES ALTER döngüsüyle eklenir (users o noktada var). */
CREATE TABLE IF NOT EXISTS recurring_realized (
  recurring_id integer NOT NULL REFERENCES recurring(id) ON DELETE CASCADE,
  ym text NOT NULL,
  tx_id integer REFERENCES transactions(id) ON DELETE SET NULL,
  card_tx_id integer REFERENCES card_txs(id) ON DELETE SET NULL,
  created_at text NOT NULL,
  PRIMARY KEY (recurring_id, ym)
);
/* Faz 9 — düzenli kalemin tutar zaman çizelgesi: YM ayında geçerli tutar = from_month <= YM olan en
   büyük from_month'lu satır. '0000-01' sentinel'i = "baştan" (PK kolonu NULL olamaz). user_id
   TENANT_TABLES ALTER döngüsüyle eklenir. */
CREATE TABLE IF NOT EXISTS recurring_amounts (
  recurring_id integer NOT NULL REFERENCES recurring(id) ON DELETE CASCADE,
  from_month text NOT NULL,
  amount double precision NOT NULL,
  PRIMARY KEY (recurring_id, from_month)
);
/* Faz 8.2 — kart ekstresi ödemesi: (kart, son ödeme günü) ödendi işareti. tx_id = üretilen gider kaydı
   ("geri al" onu da siler). Borç/projeksiyon engine'de bu işaretlere göre ekstreyi düşer. user_id
   TENANT_TABLES ALTER döngüsüyle eklenir. */
CREATE TABLE IF NOT EXISTS statement_payments (
  card_id integer NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  due text NOT NULL,
  tx_id integer REFERENCES transactions(id) ON DELETE SET NULL,
  created_at text NOT NULL,
  PRIMARY KEY (card_id, due)
);
/* Faz 15 — hesap hareket defteri. Bakiyeyi oynatan HER şey buraya bir satır yazar (aynı transaction
   içinde), böylece accounts.balance artık açıklanabilir bir sayıdır: değişmez kural
   balance = toplam(account_entries.amount) (açılış bakiyesi de bir satırdır: kind='acilis').
   kind hareketin kaynağını anlatır (islem/portfoy/mevduat/duzeltme/acilis); source_table+source_id
   kaydı geri almak/düzenlemek için kullanılır — geri alma eski tutarı yeniden HESAPLAMAZ, yazılmış
   satırı okuyup tersini uygular (düzenle/sil yollarındaki kayma sınıfı böyle kapanır). */
CREATE TABLE IF NOT EXISTS account_entries (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date text NOT NULL,
  amount double precision NOT NULL,
  kind text NOT NULL,
  source_table text,
  source_id integer,
  note text NOT NULL,
  created_at text NOT NULL
);
/* Faz 5.1 — auth. users: kayıtlı kullanıcı; sessions: server-side oturum (revoke edilebilir).
   Çok-kiracılık (user_id scoping) Faz 5.2'de gelir; şimdilik veri paylaşımlı, kayıt yalnız ilk owner'a açık. */
CREATE TABLE IF NOT EXISTS users (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token text PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at text NOT NULL,
  expires_at text NOT NULL
);
`);

  /* Faz 5.2 — çok-kiracılık: tenant tablolarına user_id (mevcut DB'lere ALTER ile eklenir; fresh'te de
     zararsız). users bu noktada kesin var (yukarıda oluşturuldu). prices/price_history GLOBAL kalır. */
  await pool.query(`
${TENANT_TABLES.map((t) => `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS user_id integer REFERENCES users(id) ON DELETE CASCADE;`).join("\n")}
-- Faz 6: portföy işlemi opsiyonel bir nakit hesaba bağlanabilir (SATIŞ +bakiye / ALIŞ −bakiye, TRY işlemde)
ALTER TABLE trades ADD COLUMN IF NOT EXISTS account_id integer REFERENCES accounts(id) ON DELETE SET NULL;
-- Faz 11: işlem opsiyonel bir portföy grubuna aitse orada raporlanır; grup silinince işlem "Gruplanmamış"a düşer
ALTER TABLE trades ADD COLUMN IF NOT EXISTS portfolio_id integer REFERENCES portfolios(id) ON DELETE SET NULL;
-- Faz 8: düzenli kalem opsiyonel bir hesaba VEYA karta bağlanır (günü gelince gerçek kayda dönüşür);
-- category_id hesap-hedefli gerçekleşen işlemin gelir/gider kategorisi; auto → cron otomatik gerçekleştirir
ALTER TABLE recurring ADD COLUMN IF NOT EXISTS account_id integer REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE recurring ADD COLUMN IF NOT EXISTS card_id integer REFERENCES cards(id) ON DELETE SET NULL;
ALTER TABLE recurring ADD COLUMN IF NOT EXISTS category_id integer REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE recurring ADD COLUMN IF NOT EXISTS auto boolean NOT NULL DEFAULT false;
-- Faz 8.2: kart otomatik ödeme talimatı — doluysa vadesi gelen ekstre cron ile bu hesaptan ödenir
ALTER TABLE cards ADD COLUMN IF NOT EXISTS pay_account_id integer REFERENCES accounts(id) ON DELETE SET NULL;
-- Otomatik talimatların BAŞLANGIÇ günü ('YYYY-MM-DD'). Otomatik yazma (tarayıcıda, otomatik.ts)
-- bu günden önceki vadelere/occurrence'lara dokunmaz — sabit 10/45 günlük pencerenin yerini aldı.
-- Talimat pasiften aktife geçtiğinde sunucu damgalar, kapanınca NULL'lanır (index.ts talimatDamgasi).
ALTER TABLE cards ADD COLUMN IF NOT EXISTS pay_since text;
ALTER TABLE recurring ADD COLUMN IF NOT EXISTS auto_since text;
-- Faz 39: kart harcamasının kategorisi. ON DELETE SET NULL (transactions.category_id ile aynı
-- kural): kategori silinmesi harcamayı SİLMEZ, yalnız kategorisiz bırakır. Mevcut satırlar NULL
-- kalır, yani "kategorisi girilmemiş" — geriye dönük bir tahmin YAPILMAZ (adından kategori
-- türetmek Faz 35'in "ekstre ödemesini adından tanıma" hatasının aynısı olurdu).
ALTER TABLE card_txs ADD COLUMN IF NOT EXISTS category_id integer REFERENCES categories(id) ON DELETE SET NULL;
-- Kart mutabakatı: son doğrulama günü (hesaplardaki last_recon_date ile aynı; fark kalemi card_txs zarfında)
ALTER TABLE cards ADD COLUMN IF NOT EXISTS last_recon_date text;
-- Faz 21: trades artık pozisyon OLAYLARI defteri — temettü ve bedelsiz de birer satır.
-- Inline CHECK'in adı Postgres'te trades_side_check olur; drop+add ile idempotent güncellenir
-- (ADD CONSTRAINT tek başına ikinci açılışta "already exists" hatası verirdi).
ALTER TABLE trades DROP CONSTRAINT IF EXISTS trades_side_check;
ALTER TABLE trades ADD CONSTRAINT trades_side_check CHECK (side IN ('ALIŞ','SATIŞ','TEMETTÜ','BEDELSİZ'));
-- Faz 16: hesap türü (mevcut hesapların hepsi 'banka' sayılır) + son mutabakat damgası
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'banka';
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_recon_date text;
-- last_recon_balance burada GERİ EKLENMEZ (E2EE aşama 5c): zarfa taşındı; geri eklense her açılışta
-- boş olarak dönerdi (bkz. check-zarf-sema.ts). CREATE TABLE'da var, çok eski kurulumda yoksa göç atlar.
-- Faz 6: e-posta doğrulama. ADD ... DEFAULT true → MEVCUT (owner) kullanıcılar doğrulanmış sayılır
-- (kilitlenmesin); ardından default'u false'a çevir → YENİ kayıtlar aktivasyon ister. İkisi de idempotent.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT true;
ALTER TABLE users ALTER COLUMN email_verified SET DEFAULT false;
-- E2EE aşama 3b: sıfır bilgi girişi. password_kdf='legacy' → password_hash = scrypt(PAROLA)
-- (eski yol); 'v2' → password_hash = scrypt(AUTH_TOKEN) ve parola sunucuya hiç gelmez.
-- MEVCUT kullanıcılar legacy doğar ve ilk girişlerinde AYNI İSTEKTE sessizce v2'ye geçer.
-- kdf_salt/kdf_params gizli değildir (girişte istemciye verilir). dek_wrapped_* sarılı
-- veri anahtarıdır — sunucu açamaz, yalnız saklar.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_kdf text NOT NULL DEFAULT 'legacy';
ALTER TABLE users ADD COLUMN IF NOT EXISTS kdf_salt text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kdf_params text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS dek_wrapped_pw text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS dek_wrapped_rk text;
-- E2EE aşama 6: bu kullanıcının TÜM zarfları şifreli (v1) — tarayıcı göçü bitirdi. Doluyken
-- sunucu bu kullanıcıdan düz metin zarf (p1) KABUL ETMEZ (index.ts, guard'tan sonraki kapı).
ALTER TABLE users ADD COLUMN IF NOT EXISTS e2ee_migrated_at text;
-- Sunucunun kendi sırları. AYRI tablo ve bu bilinçli: settings'e konamazdı, çünkü
-- /api/all global ayarların HEPSİNİ her giriş yapmış istemciye gönderiyor (data.ts) —
-- sır orada dursaydı her kullanıcı onu okurdu. Bu tablo hiçbir uçtan okunmaz.
CREATE TABLE IF NOT EXISTS server_secrets (
  key text PRIMARY KEY,
  value text NOT NULL
);
-- e-posta token'ları: hem aktivasyon ('verify') hem şifre sıfırlama ('reset')
CREATE TABLE IF NOT EXISTS email_tokens (
  token text PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('verify','reset')),
  expires_at text NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (user_id, key)
);
-- elle girilen fiyat override'ları KULLANICIYA ÖZEL (global prices = otomatik/piyasa; kullanıcının eli global'i etkilemez)
CREATE TABLE IF NOT EXISTS user_prices (
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol text NOT NULL,
  asset_type text NOT NULL,
  price double precision NOT NULL,
  updated_at text NOT NULL,
  currency text NOT NULL DEFAULT 'TRY',
  PRIMARY KEY (user_id, symbol, asset_type)
);
/* Faz 22 — asistanın UYGULADIĞI işlemlerin günlüğü ("geri al" için). Her satır bir onaylanmış
   işlemdir; undo_method/undo_path doluysa tek istekle geri alınabilir (kaydın silinmesi),
   boşsa geri alınamaz (düzenleme/silme/mutabakat — eski hâl saklanmıyor).
   TENANT_TABLES'ta DEĞİL bilinçli olarak: o liste user_id'si SONRADAN eklenen eski tablolar
   ve owner-bootstrap'taki sahipsiz satır devri içindir; bu tablo auth'tan sonra doğdu, sahipsiz
   satırı olamaz, bu yüzden user_id doğrudan NOT NULL tanımlanır. */
CREATE TABLE IF NOT EXISTS ai_actions (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id text NOT NULL,
  created_at text NOT NULL,
  tool text NOT NULL,
  summary text NOT NULL,
  undo_method text,
  undo_path text,
  undone_at text
);
CREATE INDEX IF NOT EXISTS ai_actions_user_plan ON ai_actions (user_id, plan_id);

/* ————— Faz 34: sohbet sunucuya taşındı —————
   Mesajlar localStorage'daydı: cihaza bağlıydı (telefondan "Paylaş → Finans" ile gelen SMS
   masaüstünden görünmüyordu) ve PWA yeniden kurulunca uçuyordu. Asıl gerekçe bu DEĞİL ama:
   plan da hiçbir yerde saklanmıyordu, bu iki gerçek kusur doğuruyordu —
     1) POST /ai/execute uygulanacak işlemleri İSTEMCİDEN alıyordu; sunucu yalnız plan
        kimliğini doğruluyordu, argümanları değil. Onay kartında görünen ile uygulanan
        ayrışabilirdi, yani "gördüğünü onaylıyorsun" güvencesini istemci veriyordu.
     2) Tek kullanımlılık süreç içi bir Map'teydi; Render ücretsiz katmanı uyuyup yeniden
        başlayınca kilit buharlaşıyor ve aynı plan İKİNCİ KEZ uygulanabiliyordu (tam da
        engellemek için yazılmış çift kayıt senaryosu).
   Artık plan ai_plans'ta durur: onaylanan ile uygulanan tanım olarak aynıdır ve tek
   kullanımlılık tek bir atomik UPDATE ... WHERE consumed_at IS NULL RETURNING'dir.
   TENANT_TABLES'ta değiller (ai_actions ile aynı gerekçe: auth'tan sonra doğdular). */
CREATE TABLE IF NOT EXISTS ai_conversations (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_conversations_user ON ai_conversations (user_id, id DESC);
CREATE TABLE IF NOT EXISTS ai_messages (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id integer NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content text NOT NULL,
  created_at text NOT NULL,
  /* doluysa bu mesaj bir UYGULAMA SONUCUdur: "geri al" düğmesi balonun altında,
     olayın geçtiği yerde durur (eskiden sohbetin dışında ayrı bir listedeydi) */
  plan_id text
);
CREATE INDEX IF NOT EXISTS ai_messages_conv ON ai_messages (conversation_id, id);
/* Onay bekleyen plan. actions = kullanıcıya GÖSTERİLEN listenin kendisi (özet + argümanlar):
   execute artık yalnız plan kimliği alır, gövdeye bakmaz. */
CREATE TABLE IF NOT EXISTS ai_plans (
  plan_id text PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id integer REFERENCES ai_conversations(id) ON DELETE CASCADE,
  actions text NOT NULL,
  created_at text NOT NULL,
  consumed_at text
);
CREATE INDEX IF NOT EXISTS ai_plans_user_conv ON ai_plans (user_id, conversation_id);

/* ---- Bildirimler (Faz 44) — hiçbiri zarflı değil ve bu bilinçli: içerik (govde) cihazın push
   anahtarıyla İSTEMCİDE şifrelenmiş opak baytlardır (RFC 8291), sunucu açamaz. Düz duranlar:
   abonelik adresi/anahtarları (push servisine iletmek için şart; içeriği açmaya yetmez), gönderim
   anı (tarihler zaten düz), anahtar = "kayıt kimliği:olay günü" (ikisi de zaten düz kolon). */
CREATE TABLE IF NOT EXISTS push_abonelik (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  cihaz text,
  created_at text NOT NULL,
  son_basari text
);
CREATE TABLE IF NOT EXISTS push_kuyruk (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  abonelik_id integer NOT NULL REFERENCES push_abonelik(id) ON DELETE CASCADE,
  anahtar text NOT NULL,
  zaman text NOT NULL,
  bitis text NOT NULL,
  govde text NOT NULL,
  UNIQUE (abonelik_id, anahtar)
);
CREATE INDEX IF NOT EXISTS push_kuyruk_zaman ON push_kuyruk (zaman);
-- bir cihaza giden bildirim bir daha gitmesin: plan her açılışta yeniden yüklenir, gönderilmiş
-- anahtarlar yeni plandan elenir. 90 gün sonra budanır (plan geçmiş olay içermez).
CREATE TABLE IF NOT EXISTS push_gonderilen (
  abonelik_id integer NOT NULL REFERENCES push_abonelik(id) ON DELETE CASCADE,
  anahtar text NOT NULL,
  at text NOT NULL,
  PRIMARY KEY (abonelik_id, anahtar)
);
-- planın kural sürümü: önbellekteki eski bir PWA, yeninin kurduğu planı eski kurallarla ezemesin
CREATE TABLE IF NOT EXISTS push_plan (
  user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  surum integer NOT NULL,
  at text NOT NULL
);
-- uygulanan işlem artık hangi sohbette yapıldığını bilir (eski satırlar için NULL — aşağıda arşivlenir)
ALTER TABLE ai_actions ADD COLUMN IF NOT EXISTS conversation_id integer REFERENCES ai_conversations(id) ON DELETE SET NULL;

-- kategori adı artık KULLANICI BAŞINA benzersiz (eski global UNIQUE düşürülür)
ALTER TABLE categories DROP CONSTRAINT IF EXISTS categories_name_key;
-- E2EE aşama 5: kategori adı zarfa taşınınca name kolonu YOK — kısıt da onunla düştü ve bu
-- blok onu her açılışta yeniden eklemeye çalışıp sunucuyu ÇÖKERTİRDİ. Yalnız kolon varken
-- (göç öncesi) eklenir. Ad benzersizliği artık istemcide denetleniyor.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'categories_user_name_key')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'categories' AND column_name = 'name') THEN
    ALTER TABLE categories ADD CONSTRAINT categories_user_name_key UNIQUE (user_id, name);
  END IF;
END $$;
`);

  /* Faz 9 — in-place migration: recurring.amount hâlâ varsa (eski DB) tutarları zaman çizelgesine
     taşı ve kolonu düşür. Çoklu-statement simple query = tek örtük tx (backfill + drop atomik);
     ON CONFLICT DO NOTHING yarım kalmış önceki denemeye karşı güvenlik. Sonraki boot'larda no-op.
     user_id ALTER'ları yukarıda bittiğinden kolon burada kesin var. */
  const legacyAmount = await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'recurring' AND column_name = 'amount'",
  );
  if (legacyAmount.rowCount) {
    await pool.query(`
INSERT INTO recurring_amounts (recurring_id, from_month, amount, user_id)
  SELECT id, '0000-01', amount, user_id FROM recurring
ON CONFLICT (recurring_id, from_month) DO NOTHING;
ALTER TABLE recurring DROP COLUMN amount;
`);
  }

  /* Bu kolonlardan ÖNCE açılmış talimatların gerçek başlangıç günü bilinmiyor. Eski kuralın
     (10 gün ekstre / 45 gün kalem) bu an hâlâ yakalayacağı en eski gün yazılır: göç anında
     davranış birebir aynı kalır — sonrasında sınır sabittir, pencere gibi kaymaz. Yalnız AKTİF
     ve damgasız satırlara dokunur; yeni yazmalar hep damgalandığından sonraki açılışlarda no-op. */
  const gunOnce = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  await pool.query("UPDATE cards SET pay_since=$1 WHERE pay_account_id IS NOT NULL AND pay_since IS NULL", [gunOnce(10)]);
  await pool.query(
    "UPDATE recurring SET auto_since=$1 WHERE auto AND (account_id IS NOT NULL OR card_id IS NOT NULL) AND auto_since IS NULL",
    [gunOnce(45)],
  );

  /* Sıfır/eksi fiyat yoktur: TEFAS aracısı bazı fonlar için (KLU/TP2/TLY, 2026-12) price=0
     döndürdü ve bu, eski doğru fiyatın ÜSTÜNE yazıldı — pozisyon −%100 zarar, değer grafiği
     o gün dibe. Kaynak artık reddediyor (prices.ts `gecerliFiyat`); burada önceden yazılmış
     satırlar temizlenir. prices satırı silinince pozisyon "fiyat yok" der (0 göstermekten
     dürüst), sonraki başarılı çekim yerine koyar. Her açılışta koşar, temizken no-op. */
  await pool.query("DELETE FROM prices WHERE price <= 0");
  await pool.query("DELETE FROM price_history WHERE price <= 0");
  await pool.query("DELETE FROM user_prices WHERE price <= 0");

  await pool.query(`
CREATE INDEX IF NOT EXISTS account_entries_acc_date ON account_entries (account_id, date);
CREATE INDEX IF NOT EXISTS account_entries_source ON account_entries (source_table, source_id);
`);

  /* Faz 34 — sohbet öncesi uygulanmış işlemleri ARŞİV sohbetine taşı. Geri alma artık
     konuşmanın İÇİNDE yaşıyor (sonuç mesajının altındaki düğme); bağsız kalan eski satırlara
     hiçbir ekrandan ulaşılamazdı, yani asistanın var olma sebeplerinden biri olan
     "geri alabilirdin ama göremedin" durumu geri gelirdi. Kullanıcı başına tek arşiv açılır
     ve her plan için sonuç mesajı ai_actions'tan yeniden kurulur — böylece arşiv de sıradan
     bir konuşma gibi görünür, arayüzde "mesajsız plan" diye bir kenar durum doğmaz.

     BAYRAKLA bir kez çalışır, "bağsız satır kaldı mı" ölçütüyle değil: `ai_actions`in
     conversation_id'si sohbet silinince NULL'a döner (ON DELETE SET NULL — günlük audit
     kaydıdır, sohbetle birlikte silinmez), ölçüt o olsaydı kullanıcının sildiği sohbet
     bir sonraki açılışta arşiv olarak geri gelirdi. */
  const archived = await pool.query("SELECT 1 FROM settings WHERE key='ai_actions_archived'");
  /* E2EE aşama 5d: bu SQL düz `summary`/`title`/`content` kolonlarına yazar, yani yalnız
     zarf göçünden ÖNCE koşabilir (initDb'de zarfGoc'tan önce durması bu yüzden). Bayrak
     her kurulumun ilk açılışında atıldığından normalde hiç sorun olmaz; bayrak bir şekilde
     kaybolmuş ve kolonlar düşmüşse arşivleme ATLANIR (bağsız satırlar o durumda silinmiş
     sohbetlerindir — arşivlemek silinen sohbeti geri getirirdi) ve bayrak yeniden atılır. */
  if (!archived.rowCount && await kolonVarMi("ai_actions", "summary")) {
    const orphans = await pool.query<{ user_id: number }>(
      "SELECT DISTINCT user_id FROM ai_actions WHERE conversation_id IS NULL",
    );
    for (const { user_id } of orphans.rows) {
      const conv = await pool.query<{ id: number }>(
        "INSERT INTO ai_conversations (user_id, title, created_at, updated_at) VALUES ($1,$2,$3,$3) RETURNING id",
        [user_id, "Önceki işlemler (arşiv)", nowLocal()],
      );
      const cid = conv.rows[0].id;
      await pool.query("UPDATE ai_actions SET conversation_id=$1 WHERE user_id=$2 AND conversation_id IS NULL", [cid, user_id]);
      await pool.query(
        `INSERT INTO ai_messages (user_id, conversation_id, role, content, created_at, plan_id)
           SELECT user_id, $1, 'assistant', string_agg('✓ ' || summary, chr(10) ORDER BY id), MIN(created_at), plan_id
             FROM ai_actions WHERE user_id=$2 AND conversation_id=$1
            GROUP BY user_id, plan_id ORDER BY MIN(id)`,
        [cid, user_id],
      );
    }
  }
  if (!archived.rowCount)
    await pool.query("INSERT INTO settings (key, value) VALUES ('ai_actions_archived', $1) ON CONFLICT (key) DO NOTHING", [nowLocal()]);

  /* Faz 15 — hareket defterini mevcut veriden bir kez doldur. Defterin kuralı balance = Σ entries
     olduğundan, geçmişten üretilebilen hareketler (hesaba bağlı işlemler, TRY portföy işlemleri,
     mevduat anaparaları) yazılır ve kalan fark hesabın **açılış bakiyesi** satırına konur — böylece
     hiçbir bakiye değişmeden değişmez kural sağlanır. Bir kez çalışır (settings bayrağı); dolum
     yapılmazsa eski kayıtların silinmesi bakiyeyi kaydırırdı (geri alma deftere bakıyor). */
  /* Bu dolum `a.balance` okur, yani KOLON VARKEN koşabilir. Kolonu olmayan bir veritabanı
     ya sıfırdan kurulmuştur (dolacak geçmiş yok) ya da dolumu çoktan yapıp kolonu
     düşürmüştür — ikisinde de atlanması doğru. Kolon kontrolü olmadan sıfırdan kurulum
     bu SQL'de patlardı. */
  const balanceVar = await kolonVarMi("accounts", "balance");
  const done = await pool.query("SELECT 1 FROM settings WHERE key='account_entries_backfilled'");
  if (balanceVar && !done.rowCount) {
    const now = nowLocal(), today = todayLocal();
    await pool.query(`
INSERT INTO account_entries (account_id, date, amount, kind, source_table, source_id, note, created_at, user_id)
  SELECT t.account_id, t.date, t.amount, 'islem', 'transactions', t.id, t.name, '${now}', t.user_id
    FROM transactions t WHERE t.account_id IS NOT NULL;
INSERT INTO account_entries (account_id, date, amount, kind, source_table, source_id, note, created_at, user_id)
  SELECT tr.account_id, tr.date,
         CASE WHEN tr.side = 'SATIŞ' THEN tr.qty * tr.price - COALESCE(tr.fee, 0)
              ELSE -(tr.qty * tr.price + COALESCE(tr.fee, 0)) END,
         'portfoy', 'trades', tr.id, tr.symbol || ' ' || tr.side, '${now}', tr.user_id
    FROM trades tr WHERE tr.account_id IS NOT NULL AND COALESCE(tr.currency, 'TRY') = 'TRY';
INSERT INTO account_entries (account_id, date, amount, kind, source_table, source_id, note, created_at, user_id)
  SELECT d.account_id, d.open_date, -d.principal, 'mevduat', 'deposits', d.id, d.name, '${now}', d.user_id
    FROM deposits d WHERE d.account_id IS NOT NULL;
INSERT INTO account_entries (account_id, date, amount, kind, source_table, source_id, note, created_at, user_id)
  SELECT a.id,
         COALESCE((SELECT MIN(e.date) FROM account_entries e WHERE e.account_id = a.id), '${today}'),
         a.balance - COALESCE((SELECT SUM(e.amount) FROM account_entries e WHERE e.account_id = a.id), 0),
         'acilis', NULL, NULL, 'Açılış bakiyesi', '${now}', a.user_id
    FROM accounts a
   WHERE a.balance - COALESCE((SELECT SUM(e.amount) FROM account_entries e WHERE e.account_id = a.id), 0) <> 0;
INSERT INTO settings (key, value) VALUES ('account_entries_backfilled', '${today}') ON CONFLICT (key) DO NOTHING;
`);
  }

  /* ————— `accounts.balance` kolonunu düşür (E2EE aşama 1a) —————
     Bakiye artık defterden türetiliyor; kolon ikinci bir gerçek olarak duruyor ve
     yazılmadığı için bayatlıyor (yeni hesapta 0 kalır, /api/export'a öyle girer).

     Düşürme GERİ ALINAMAZ, o yüzden koşulsuz yapılmıyor: önce canlı veritabanında
     "kolon = Σ hareketler" ölçülür ve yalnız TEMİZSE düşülür. Drift varsa kolon
     yerinde bırakılır ve hangi hesapların ayrıştığı loglanır — o durumda bile
     uygulama doğru çalışır (bakiye zaten defterden geliyor), yalnız temizlik ertelenir.
     Karşılaştırma 1e-9 EŞİĞİYLE: float artığı (ölçüldü, ~2e-12) `<> 0` ile bakılsaydı
     sağlam bir defteri "drift" sayıp kolonu sonsuza dek düşürmezdi. */
  if (await kolonVarMi("accounts", "balance")) {
    const { rows } = await pool.query(
      `SELECT a.id, a.name, a.balance - COALESCE(SUM(e.amount), 0) AS fark
         FROM accounts a LEFT JOIN account_entries e ON e.account_id = a.id
        GROUP BY a.id, a.name, a.balance
       HAVING abs(a.balance - COALESCE(SUM(e.amount), 0)) > 1e-9`,
    );
    if (rows.length) {
      console.warn(
        `[db] accounts.balance DÜŞÜRÜLMEDİ — ${rows.length} hesapta defter bakiyeyi açıklamıyor: ` +
        rows.map((r: any) => `#${r.id} ${r.name} (fark ${r.fark})`).join(", ") +
        ". Bakiye defterden türetildiği için uygulama doğru çalışır; farkın sebebi bulunup düzeltilince kolon kendiliğinden düşer.",
      );
    } else {
      await pool.query("ALTER TABLE accounts DROP COLUMN IF EXISTS balance");
      console.log("[db] accounts.balance düşürüldü (defter temizdi) — bakiye artık yalnız account_entries'ten türetiliyor.");
    }
  }

  await zarfGoc();
}

/* ————— Hassas kolonları zarfa taşı (E2EE aşama 5) —————
   Tablo ve kolon listesi ELLE yazılmıyor, alan haritasından (`@finans/crypto/map`) türüyor:
   elle yazılmış bir göç, istemcinin zarfı açarken baktığı listeyle ayrışabilirdi.

   Veri bu noktada DÜZ METİN olduğu için göçü sunucu yapabiliyor: kolonlar bir `p1:` zarfına
   (düz JSON) toplanıp düşürülüyor. Aşama 6'da `p1` → `v1` (şifreli) dönüşümünü sunucu
   YAPAMAZ — anahtar yok; o dönüşüm kullanıcı giriş yaptığında tarayıcıda olur.

   Kendini koşullar ve yeniden çalıştırılabilir: taşınacak kolon kalmamışsa hiçbir şey yapmaz.
   Haritaya SONRADAN eklenen bir alan için mevcut `p1` zarfına BİRLEŞTİRİR (jsonb ||) — ama
   birleştirme YIKICI DEĞİLDİR: kolondaki NULL, zarftaki değerin üzerine yazılmaz. Sebep: bir
   `ADD COLUMN IF NOT EXISTS` satırı zarfa taşınmış bir kolonu her açılışta BOŞ olarak geri
   eklerse, düz birleştirme gerçek değeri sessizce NULL'la ezerdi (her yeniden başlatmada).
   Bunu derleme kapısı da ayrıca yakalar (scripts/check-zarf-sema.ts). Ayrıca
   şifreli (`v1`) zarfa sunucu alan ekleyemez — öyle bir satırda o kolon doluysa kolonu
   DÜŞÜRMEZ ve loglar (veri kaybından iyidir; o durumda göç istemcide yapılmalı).
   Her tablo kendi işleminde: yarıda kalırsa o tablo hiç değişmemiş olur. */
async function zarfGoc(): Promise<void> {
  for (const [tablo, alanlar] of Object.entries(ZARF) as [string, readonly string[]][]) {
    const kalan: string[] = [];
    for (const a of alanlar) if (await kolonVarMi(tablo, a)) kalan.push(a);
    if (!kalan.length) continue;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`ALTER TABLE ${tablo} ADD COLUMN IF NOT EXISTS enc text`);
      const obj = `jsonb_build_object(${kalan.map((a) => `'${a}', ${a}`).join(", ")})`;
      const r = await client.query(
        `UPDATE ${tablo}
            SET enc = $1 || (CASE WHEN enc IS NULL THEN ${obj}
                                  ELSE substr(enc, 4)::jsonb || jsonb_strip_nulls(${obj}) END)::text
          WHERE enc IS NULL OR enc LIKE 'p1:%'`, [ZARF_DUZ]);
      const sifreliDolu = await client.query(
        `SELECT count(*)::int AS n FROM ${tablo} WHERE enc NOT LIKE 'p1:%' AND (${kalan.map((a) => `${a} IS NOT NULL`).join(" OR ")})`);
      if (sifreliDolu.rows[0].n > 0) {
        await client.query("COMMIT");
        console.error(`[db] ${tablo}: ${sifreliDolu.rows[0].n} şifreli satırda ${kalan.join(",")} dolu — sunucu şifreli zarfa ekleyemez, kolonlar DÜŞÜRÜLMEDİ (istemci göçü gerekli).`);
        continue;
      }
      await client.query(`ALTER TABLE ${tablo} ${kalan.map((a) => `DROP COLUMN ${a}`).join(", ")}`);
      await client.query("COMMIT");
      console.log(`[db] ${tablo}: ${kalan.join(",")} zarfa taşındı (${r.rowCount} satır, p1).`);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e; // yarım göçle açılmaktansa açılmamak — veri bütünlüğü sunucunun ayakta olmasından önemli
    } finally { client.release(); }
  }
}

/** Bir kolon şemada var mı — tek seferlik göçlerin kendilerini koşullamasına yarar. */
async function kolonVarMi(tablo: string, kolon: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2",
    [tablo, kolon],
  );
  return !!rowCount;
}
