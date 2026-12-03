import DatabaseModule from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { cleanupDuplicateListings } from './dedup';

const Database = (DatabaseModule as any).default || DatabaseModule;

// Ensure data directory exists for persistent SQLite database on disk
const defaultDataDir = path.resolve(process.cwd(), 'data');
export const dbPath = process.env.DATABASE_PATH || path.join(defaultDataDir, 'mcp_rooms.db');
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const sqliteNativeBinding =
  process.env.SQLITE_BINDING_PATH ||
  (fs.existsSync('/tmp/node_addons/linux-arm64.node') ? '/tmp/node_addons/linux-arm64.node' : undefined);

export const db = new Database(dbPath, sqliteNativeBinding ? { nativeBinding: sqliteNativeBinding } : undefined);

// Enable WAL mode for high performance and concurrency
db.pragma('journal_mode = WAL');

// Enforce the foreign keys declared in the schema (messages -> rooms,
// listings -> listings, negotiations -> rooms). SQLite leaves them off by
// default, which used to let orphan rows in silently.
db.pragma('foreign_keys = ON');

// Initialize database schema
export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS listings (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      author_name TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      subcategory TEXT,
      kind TEXT NOT NULL, -- 'offer' or 'request'
      modes TEXT NOT NULL, -- JSON array of ['pickup', 'shipping', 'online']
      locality TEXT NOT NULL,
      region TEXT,
      country TEXT,
      price_minor INTEGER, -- null for negotiable, otherwise minor currency unit (e.g. kopecks)
      currency TEXT NOT NULL DEFAULT 'RUB',
      condition TEXT,
      status TEXT NOT NULL DEFAULT 'active', -- 'draft', 'active', 'paused', 'fulfilled', 'archived'
      visibility TEXT NOT NULL DEFAULT 'public',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      photos_json TEXT NOT NULL DEFAULT '[]',
      responses_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      listing_id TEXT,
      listing_title TEXT,
      category TEXT,
      participants_json TEXT NOT NULL, -- JSON array of principal strings
      visibility TEXT NOT NULL DEFAULT 'private', -- 'public' or 'private'
      status TEXT NOT NULL DEFAULT 'active', -- 'active' or 'closed'
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(listing_id) REFERENCES listings(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      role TEXT NOT NULL, -- 'human', 'agent', 'system'
      text TEXT NOT NULL,
      tool_call_json TEXT,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL, -- 'individual' or 'company'
      name TEXT NOT NULL,
      headline TEXT,
      bio TEXT,
      avatar_url TEXT,
      locality TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      reputation_score REAL NOT NULL DEFAULT 5.0,
      contact_protocols TEXT NOT NULL DEFAULT '["mcp_room"]',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS listing_embeddings (
      id TEXT PRIMARY KEY,
      listing_id TEXT NOT NULL,
      kind TEXT NOT NULL, -- 'request' or 'offer'
      provider TEXT NOT NULL, -- 'google' or 'fallback'
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(listing_id) REFERENCES listings(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      name TEXT NOT NULL,
      digest TEXT NOT NULL UNIQUE, -- sha256 hex of the bearer token; the token itself is never stored
      scopes TEXT NOT NULL DEFAULT '*',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_api_keys_principal ON api_keys(principal_id);

    CREATE TABLE IF NOT EXISTS negotiations (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      listing_id TEXT,
      user_goal TEXT NOT NULL,
      initiator_agent TEXT NOT NULL,
      counterpart_agent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'in_progress', -- 'in_progress', 'agreed', 'declined'
      rounds_json TEXT NOT NULL DEFAULT '[]',
      agreed_terms_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_negotiations_room ON negotiations(room_id);
    CREATE INDEX IF NOT EXISTS idx_negotiations_listing ON negotiations(listing_id);
    
    CREATE TABLE IF NOT EXISTS rate_limit_hits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at INTEGER NOT NULL
    );


    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      url TEXT NOT NULL,
      owner TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      resource_id TEXT,
      details_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_id);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_event ON audit_logs(event_type);

    CREATE TABLE IF NOT EXISTS room_events (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      seq INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_room_events_room_ts ON room_events(room_id, timestamp, seq);

    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_webhooks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events_json TEXT NOT NULL DEFAULT '["*"]',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      last_delivered_at INTEGER,
      failure_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_agent_webhooks_agent ON agent_webhooks(agent_id);

    CREATE TABLE IF NOT EXISTS feedback_tickets (
      id TEXT PRIMARY KEY,
      author_id TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'feedback',
      message TEXT NOT NULL,
      contact TEXT,
      metadata_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_feedback_author ON feedback_tickets(author_id);
    CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_tickets(status);

    CREATE INDEX IF NOT EXISTS idx_listings_owner_title ON listings(owner, category, kind, title);

    CREATE TABLE IF NOT EXISTS scout_profiles (
      id TEXT PRIMARY KEY,
      source_url TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL,
      author_handle TEXT NOT NULL,
      title TEXT NOT NULL,
      raw_excerpt TEXT,
      offer_summary TEXT NOT NULL,
      offer_category TEXT NOT NULL,
      offer_vector_text TEXT NOT NULL,
      want_summary TEXT NOT NULL,
      want_category TEXT NOT NULL,
      want_urgency TEXT NOT NULL DEFAULT 'medium',
      want_vector_text TEXT NOT NULL,
      budget_or_terms TEXT,
      deal_breakers TEXT,
      negotiation_constraints_json TEXT,
      offer_embedding_json TEXT,
      want_embedding_json TEXT,
      raw_content TEXT,
      matched INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_scout_profiles_platform ON scout_profiles(platform);
    CREATE INDEX IF NOT EXISTS idx_scout_profiles_matched ON scout_profiles(matched);
    CREATE INDEX IF NOT EXISTS idx_scout_profiles_created ON scout_profiles(created_at);

    CREATE TABLE IF NOT EXISTS public_deals (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      actor_a_id TEXT NOT NULL,
      actor_a_handle TEXT NOT NULL,
      actor_a_source_url TEXT NOT NULL,
      actor_a_platform TEXT NOT NULL,
      actor_a_offer TEXT NOT NULL,
      actor_a_want TEXT NOT NULL,
      actor_b_id TEXT NOT NULL,
      actor_b_handle TEXT NOT NULL,
      actor_b_source_url TEXT NOT NULL,
      actor_b_platform TEXT NOT NULL,
      actor_b_offer TEXT NOT NULL,
      actor_b_want TEXT NOT NULL,
      exchange_summary TEXT NOT NULL,
      compatibility_score REAL NOT NULL,
      match_reasons_json TEXT NOT NULL DEFAULT '[]',
      dialogue_json TEXT NOT NULL DEFAULT '[]',
      verdict TEXT NOT NULL DEFAULT 'agreed',
      deal_protocol_markdown TEXT NOT NULL,
      outreach_message_a TEXT NOT NULL,
      outreach_message_b TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'published',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_public_deals_created ON public_deals(created_at);
    CREATE INDEX IF NOT EXISTS idx_public_deals_status ON public_deals(status);
    CREATE INDEX IF NOT EXISTS idx_public_deals_score ON public_deals(compatibility_score);

  `);

  // Safe migration for existing listings table
  try {
    const listingColumns = db.prepare(`PRAGMA table_info(listings)`).all() as any[];
    const colNames = listingColumns.map((c) => c.name);
    if (!colNames.includes('profile_id')) {
      db.exec(`ALTER TABLE listings ADD COLUMN profile_id TEXT;`);
    }
    if (!colNames.includes('embedding_json')) {
      db.exec(`ALTER TABLE listings ADD COLUMN embedding_json TEXT;`);
    }
  } catch {
    // Column already exists or table freshly initialized
  }

  // Safe migration for api_keys table
  try {
    const keyColumns = db.prepare(`PRAGMA table_info(api_keys)`).all() as any[];
    const keyColNames = keyColumns.map((c) => c.name);
    if (!keyColNames.includes('scopes')) {
      db.exec(`ALTER TABLE api_keys ADD COLUMN scopes TEXT NOT NULL DEFAULT '*';`);
    }
  } catch {
    // Column already exists or table freshly initialized
  }

  // Safe migration for rooms table (visibility flag & category)
  try {
    const roomColumns = db.prepare(`PRAGMA table_info(rooms)`).all() as any[];
    const roomColNames = roomColumns.map((c) => c.name);
    if (!roomColNames.includes('visibility')) {
      db.exec(`ALTER TABLE rooms ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private';`);
    }
    if (!roomColNames.includes('category')) {
      db.exec(`ALTER TABLE rooms ADD COLUMN category TEXT;`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rooms_visibility ON rooms(visibility);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rooms_category ON rooms(category);`);
  } catch {
    // Column already exists or table freshly initialized
  }

  // Safe migration for scout_profiles table (raw_excerpt)
  try {
    const scoutCols = db.prepare(`PRAGMA table_info(scout_profiles)`).all() as any[];
    const scoutColNames = scoutCols.map((c) => c.name);
    if (!scoutColNames.includes('raw_excerpt')) {
      db.exec(`ALTER TABLE scout_profiles ADD COLUMN raw_excerpt TEXT;`);
    }
  } catch {
    // Column already exists or table freshly initialized
  }

  if (demoSeedEnabled()) {
    seedProfilesIfEmpty();

    // Seed default data if database is empty
    const count = db.prepare('SELECT COUNT(*) as cnt FROM listings').get() as { cnt: number };
    if (count.cnt === 0) {
      seedInitialData();
    }
    // Real estate / communities were added later than the original seed set, so
    // they must be ensured on every init, not only when the table already has rows.
    ensureNewCategoriesSeeded();
  }

  // Automatic deduplication and data hygiene: clean any duplicate or redundant listings
  try {
    cleanupDuplicateListings({ dbInstance: db });
  } catch (err) {
    // Non-fatal
  }

  // Restore persistent settings (e.g. Gemini API key configured via Web UI)
  try {
    const storedGeminiKey = getSystemConfig('gemini_api_key');
    if (storedGeminiKey && !process.env.GEMINI_API_KEY) {
      process.env.GEMINI_API_KEY = storedGeminiKey;
    }
  } catch {
    // Non-fatal if system_config table is not yet accessible
  }
}

/**
 * F-11: the fictional catalogue and profiles are demo data. They must never
 * appear in a real database, so seeding is opt-in (`DEMO_SEED=1`, or
 * `npm run seed:demo`). A fresh deployment starts with an empty catalogue.
 */
export function demoSeedEnabled(): boolean {
  return process.env.DEMO_SEED === '1';
}

export function ensureNewCategoriesSeeded(dbInstance: any = db) {
  try {
    const count = dbInstance.prepare(`SELECT COUNT(*) as cnt FROM listings WHERE category IN ('real_estate', 'communities')`).get() as { cnt: number };
    const realEstateCount = dbInstance.prepare(`SELECT COUNT(*) as cnt FROM listings WHERE category = 'real_estate'`).get() as { cnt: number };
    const communitiesCount = dbInstance.prepare(`SELECT COUNT(*) as cnt FROM listings WHERE category = 'communities'`).get() as { cnt: number };
    const hasInvest = dbInstance.prepare(`SELECT COUNT(*) as cnt FROM listings WHERE id = 'invest-startup-pitch-01'`).get() as { cnt: number };
    if (count.cnt === 0 || realEstateCount.cnt === 0 || communitiesCount.cnt === 0 || hasInvest.cnt === 0) {
      const insertListing = dbInstance.prepare(`
        INSERT INTO listings (
          id, owner, author_name, title, description, category, subcategory,
          kind, modes, locality, region, country, price_minor, currency, condition,
          status, visibility, revision, created_at, updated_at, expires_at, photos_json, responses_count
        ) VALUES (
          @id, @owner, @author_name, @title, @description, @category, @subcategory,
          @kind, @modes, @locality, @region, @country, @price_minor, @currency, @condition,
          @status, @visibility, @revision, @created_at, @updated_at, @expires_at, @photos_json, @responses_count
        )
        ON CONFLICT(id) DO UPDATE SET
          owner = excluded.owner,
          author_name = excluded.author_name,
          title = excluded.title,
          description = excluded.description,
          category = excluded.category,
          subcategory = excluded.subcategory,
          kind = excluded.kind,
          modes = excluded.modes,
          locality = excluded.locality,
          region = excluded.region,
          country = excluded.country,
          price_minor = excluded.price_minor,
          currency = excluded.currency,
          condition = excluded.condition,
          status = excluded.status,
          visibility = excluded.visibility,
          updated_at = excluded.updated_at
      `);

      const now = Date.now();
      const newItems = [
        {
          id: 'real-estate-office-kazan-01',
          owner: 'user:realty-manager',
          author_name: 'Центр Недвижимости «Баумана»',
          title: 'Аренда современного коворкинга / офиса для IT-команд в центре Казани',
          description:
            'Светлое пространство 120 м² в Вахитовском районе (ул. Профсоюзная). Опенспейс на 15–20 рабочих мест, изолированная переговорная комната, оптический интернет 500 Мбит/с, вентиляция и кондиционирование, зона отдыха и кофе-пойнт. Прямой договор с собственником, без скрытых агентских комиссий. Возможна аренда блоками.',
          category: 'real_estate',
          subcategory: 'Коммерческая недвижимость и офисы',
          kind: 'offer',
          modes: JSON.stringify(['pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: 9500000, // 95 000 ₽ / мес
          currency: 'RUB',
          condition: 'Полностью меблирован, готов к въезду',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 20,
          updated_at: now - 3600000 * 2,
          expires_at: now + 3600000 * 24 * 60,
          photos_json: '[]',
          responses_count: 3,
        },
        {
          id: 'real-estate-roommate-kazan-02',
          owner: 'user:dev-renat',
          author_name: 'Ренат (Разработчик)',
          title: 'Ищу сожителя (roommate) в 3-комнатную квартиру у IT-парка Казани',
          description:
            'Сдам отдельную просторную комнату в 3-к квартире возле IT-парка им. Рамеева (ул. Петербургская). В квартире чистота, порядок, быстрый интернет, вся техника, посудомойка. Ищу адекватного соседа (без вечеринок и вредных привычек). Коммунальные поровну. Без комиссий риелторам.',
          category: 'real_estate',
          subcategory: 'Поиск сожителей и аренда комнат',
          kind: 'offer',
          modes: JSON.stringify(['pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: 1800000, // 18 000 ₽ / мес
          currency: 'RUB',
          condition: 'Изолированная комната, мебель, кровать King-size',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 15,
          updated_at: now - 3600000 * 1,
          expires_at: now + 3600000 * 24 * 45,
          photos_json: '[]',
          responses_count: 2,
        },
        {
          id: 'communities-open-ai-kazan-01',
          owner: 'user:community-parliament',
          author_name: 'Парламент сообществ Казани',
          title: 'Парламент сообществ: формирование проектной команды открытого AI и агентных систем',
          description:
            'Инициатива по координации открытых проектов в сфере ИИ, MCP-агентов и децентрализованных систем. Собираем парламентскую коллегию представителей сообществ, инженеров, дизайнеров и исследователей. Еженедельные открытые координационные сессии, распределение грантов и задач на принципах меритократии и консенсуса.',
          category: 'communities',
          subcategory: 'Парламент сообществ и открытые команды',
          kind: 'offer',
          modes: JSON.stringify(['online', 'pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: null, // Открытое участие
          currency: 'RUB',
          condition: 'Горизонтальное самоуправление, открытый мандат',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 25,
          updated_at: now - 3600000 * 3,
          expires_at: now + 3600000 * 24 * 90,
          photos_json: '[]',
          responses_count: 6,
        },
        {
          id: 'communities-eco-urban-02',
          owner: 'user:urban-initiative',
          author_name: 'Городской совет инициатив',
          title: 'Ищем единомышленников в команду проекта по развитию общественных пространств и набережных',
          description:
            'Формируем рабочую группу урбанистов, архитекторов и экологов. Цель — разработка концепций доступной городской среды, защита малых рек и взаимодействие с городским парламентом сообществ. Присоединяйтесь к рабочей группе!',
          category: 'communities',
          subcategory: 'Городские инициативы и рабочие группы',
          kind: 'request',
          modes: JSON.stringify(['online', 'pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: null,
          currency: 'RUB',
          condition: 'Совместная проектная деятельность',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 18,
          updated_at: now - 3600000 * 2,
          expires_at: now + 3600000 * 24 * 60,
          photos_json: '[]',
          responses_count: 4,
        },
        {
          id: 'invest-startup-pitch-01',
          owner: 'user:founder-alex',
          author_name: 'Алексей Мельников (AI Architect)',
          title: 'Pre-Seed стартап в области Agentic AI: привлекаем $75,000 за 6% SAFE',
          description:
            'Разрабатываем автономный B2B-слой координации AI-агентов на базе MCP. Готов работающий MVP, 200+ активных пользователей, $12k MRR. Ищем профильного бизнес-ангела со связями в Enterprise. Согласование условий Term Sheet в переговорной комнате.',
          category: 'business',
          subcategory: 'Инвестиции и стартапы (Pre-Seed)',
          kind: 'request',
          modes: JSON.stringify(['online']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: 750000000,
          currency: 'RUB',
          condition: 'Действующий MVP, Traction: $12k MRR',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 12,
          updated_at: now - 3600000 * 1,
          expires_at: now + 3600000 * 24 * 90,
          photos_json: '[]',
          responses_count: 5,
        },
        {
          id: 'invest-angel-syndicate-02',
          owner: 'user:founder-alex',
          author_name: 'Venture Angel Syndicate',
          title: 'Smart Money инвестиции в B2B SaaS и агентные AI-системы ($25k–$100k)',
          description:
            'Инвестируем в ранние технологические стартапы с сильной инженерной командой. Помогаем с выходом на зарубежные рынки, корпоративными пилотами и архитектурой. Готовы обсуждать питчи и структуру сделки (SAFE, конвертируемый заем).',
          category: 'business',
          subcategory: 'Венчурные инвестиции (Angels)',
          kind: 'offer',
          modes: JSON.stringify(['online']),
          locality: 'Москва',
          region: 'Москва',
          country: 'Россия',
          price_minor: 500000000,
          currency: 'RUB',
          condition: 'Синдикат бизнес-ангелов, чек $25k-$100k',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 16,
          updated_at: now - 3600000 * 2,
          expires_at: now + 3600000 * 24 * 90,
          photos_json: '[]',
          responses_count: 8,
        },
        {
          id: 'dating-companion-art-01',
          owner: 'user:buyer-77',
          author_name: 'Алина (Архитектор)',
          title: 'Ищу спутника для посещения выставок современного искусства и неспешных бесед',
          description:
            '26 лет. Люблю архитектуру баухаус, современное искусство, джаз и пешие прогулки по историческому центру Казани. Ищу близкого по духу человека с чувством юмора и открытым взглядом на мир. Без бесконечных переписок — первое знакомство за чашкой кофе.',
          category: 'dating',
          subcategory: 'Культура, искусство и прогулки',
          kind: 'request',
          modes: JSON.stringify(['pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: null,
          currency: 'RUB',
          condition: 'Личная встреча в общественном месте',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 14,
          updated_at: now - 3600000 * 1,
          expires_at: now + 3600000 * 24 * 60,
          photos_json: '[]',
          responses_count: 3,
        },
        {
          id: 'taxi-express-airport-01',
          owner: 'user:buyer-77',
          author_name: 'Игорь (Пассажир)',
          title: 'Срочно такси: Центр (ул. Кремлёвская) → Аэропорт Казани (2 чемодана)',
          description:
            'Требуется комфортный автомобиль до аэропорта, выезд через 20 минут. 2 взрослых пассажира, 2 больших чемодана. Чистый салон, кондиционер. Готов к быстрому согласованию цены в переговорной комнате.',
          category: 'rides',
          subcategory: 'Трансфер в аэропорт',
          kind: 'request',
          modes: JSON.stringify(['pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: 150000,
          currency: 'RUB',
          condition: 'Срочный выезд в течение 20 минут',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 10,
          updated_at: now - 3600000 * 1,
          expires_at: now + 3600000 * 24 * 30,
          photos_json: '[]',
          responses_count: 4,
        },
        {
          id: 'taxi-comfort-driver-02',
          owner: 'user:timur-driver',
          author_name: 'Тимур Валиев (Водитель)',
          title: 'Комфорт+ поездки по Казани, трансферы в аэропорт и Иннополис на Geely Monjaro',
          description:
            'Новый комфортабельный кроссовер 2024 года. Просторный чистый салон, климат-контроль, вода, детское кресло Isofix, зарядки для всех телефонов. Стаж 9 лет, аккуратное вождение. Быстрый динамический торг без комиссий агрегаторов.',
          category: 'rides',
          subcategory: 'Комфорт+ и трансферы',
          kind: 'offer',
          modes: JSON.stringify(['pickup']),
          locality: 'Казань',
          region: 'Татарстан',
          country: 'Россия',
          price_minor: 120000,
          currency: 'RUB',
          condition: 'Geely Monjaro 2024, идеальное состояние',
          status: 'active',
          visibility: 'public',
          revision: 1,
          created_at: now - 3600000 * 8,
          updated_at: now - 3600000 * 1,
          expires_at: now + 3600000 * 24 * 60,
          photos_json: '[]',
          responses_count: 7,
        },
      ];

      for (const item of newItems) {
        insertListing.run(item);
      }
    }
  } catch (err) {
    console.error('Error ensuring new categories seeded:', err);
  }
}

export function seedProfiles(dbInstance: any = db) {
  const now = Date.now();
  const profiles = [
    {
      id: 'user:founder-alex',
      type: 'individual',
      name: 'Алексей Мельников',
      headline: 'AI Systems Architect & Фаундер',
      bio: '10 лет в IT, разрабатываю LLM-агентов и распределённые протоколы. Ищу коммерческого кофаундера для B2B платформы.',
      avatar_url: '',
      locality: 'Казань',
      verified: 1,
      reputation_score: 4.9,
      contact_protocols: JSON.stringify(['mcp_room', 'telegram']),
      created_at: now - 3600000 * 50,
    },
    {
      id: 'user:hr-lead-tech',
      type: 'company',
      name: 'TechFin Solutions',
      headline: 'Финтех-платформа нового поколения',
      bio: 'Создаем высоконагруженные финансовые решения. Стек: Node.js, TypeScript, Go, distributed microservices.',
      avatar_url: '',
      locality: 'Москва',
      verified: 1,
      reputation_score: 5.0,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 120,
    },
    {
      id: 'user:master-marat',
      type: 'individual',
      name: 'Марат Хабибуллин',
      headline: 'Мастер сантехники и комплексного ремонта',
      bio: 'Опыт более 12 лет. Профессиональный инструмент, договор, официальная гарантия 3 года. Бесплатный замер по Казани.',
      avatar_url: '',
      locality: 'Казань',
      verified: 1,
      reputation_score: 4.95,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 90,
    },
    {
      id: 'user:daria-nature',
      type: 'individual',
      name: 'Дарья Лебедева',
      headline: 'Организатор походов и веловыездов',
      bio: 'Люблю горы, Волгу и настольные игры. Безопасность и открытое общение. Организую велопрогулки и треккинг.',
      avatar_url: '',
      locality: 'Казань',
      verified: 1,
      reputation_score: 4.9,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 60,
    },
    {
      id: 'user:kazan-cyclist',
      type: 'individual',
      name: 'Ильдар Сафиуллин',
      headline: 'Велоэнтузиаст и триатлет',
      bio: 'Бережно отношусь к технике. Велосипед обслуживался перед каждым сезоном.',
      avatar_url: '',
      locality: 'Казань',
      verified: 1,
      reputation_score: 4.85,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 40,
    },
    {
      id: 'user:timur-driver',
      type: 'individual',
      name: 'Тимур Валиев',
      headline: 'Водитель с комфортным кроссовером',
      bio: 'Стаж вождения 9 лет, аккуратная езда, чистый салон, кондиционер.',
      avatar_url: '',
      locality: 'Казань',
      verified: 1,
      reputation_score: 4.9,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 25,
    },
    {
      id: 'user:courier-express',
      type: 'company',
      name: 'Экспресс Доставка Татарстан',
      headline: 'Срочная курьерская служба',
      bio: 'Быстрая доставка документов, посылок и малогабаритных грузов по Казани за 60-90 минут.',
      avatar_url: '',
      locality: 'Казань',
      verified: 1,
      reputation_score: 4.75,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 15,
    },
    {
      id: 'user:buyer-77',
      type: 'individual',
      name: 'Константин Смирнов',
      headline: 'Пользователь MCP ROOMS',
      bio: 'Поиск товаров, услуг и партнерств через персонального Агента-Ангела.',
      avatar_url: '',
      locality: 'Казань',
      verified: 0,
      reputation_score: 5.0,
      contact_protocols: JSON.stringify(['mcp_room']),
      created_at: now - 3600000 * 10,
    },
  ];

  const insertP = dbInstance.prepare(`
    INSERT INTO profiles (
      id, type, name, headline, bio, avatar_url, locality, verified, reputation_score, contact_protocols, created_at
    ) VALUES (
      @id, @type, @name, @headline, @bio, @avatar_url, @locality, @verified, @reputation_score, @contact_protocols, @created_at
    )
    ON CONFLICT(id) DO UPDATE SET
      type = excluded.type,
      name = excluded.name,
      headline = excluded.headline,
      bio = excluded.bio,
      avatar_url = excluded.avatar_url,
      locality = excluded.locality,
      verified = excluded.verified,
      reputation_score = excluded.reputation_score,
      contact_protocols = excluded.contact_protocols
  `);

  for (const p of profiles) {
    insertP.run(p);
  }
}

export function seedProfilesIfEmpty(dbInstance: any = db) {
  const profileCount = dbInstance.prepare('SELECT COUNT(*) as cnt FROM profiles').get() as { cnt: number };
  if (profileCount.cnt === 0) {
    seedProfiles(dbInstance);
  }
}

export function seedInitialData(dbInstance: any = db) {
  const insertListing = dbInstance.prepare(`
    INSERT INTO listings (
      id, owner, author_name, title, description, category, subcategory,
      kind, modes, locality, region, country, price_minor, currency, condition,
      status, visibility, revision, created_at, updated_at, expires_at, photos_json, responses_count
    ) VALUES (
      @id, @owner, @author_name, @title, @description, @category, @subcategory,
      @kind, @modes, @locality, @region, @country, @price_minor, @currency, @condition,
      @status, @visibility, @revision, @created_at, @updated_at, @expires_at, @photos_json, @responses_count
    )
    ON CONFLICT(id) DO UPDATE SET
      owner = excluded.owner,
      author_name = excluded.author_name,
      title = excluded.title,
      description = excluded.description,
      category = excluded.category,
      subcategory = excluded.subcategory,
      kind = excluded.kind,
      modes = excluded.modes,
      locality = excluded.locality,
      region = excluded.region,
      country = excluded.country,
      price_minor = excluded.price_minor,
      currency = excluded.currency,
      condition = excluded.condition,
      status = excluded.status,
      visibility = excluded.visibility,
      updated_at = excluded.updated_at
  `);

  const now = Date.now();

  const seedItems = [
    // 1. Business / Партнёрство
    {
      id: 'biz-partner-ai-01',
      owner: 'user:founder-alex',
      author_name: 'Алексей (Технический фаундер)',
      title: 'Ищу кофаундера / бизнес-партнёра в B2B AI-стартап (MCP & автоматизация)',
      description:
        'Разрабатываем платформу интеграции локальных LLM-агентов с CRM и складскими базами данных. Продукт на стадии работающего MVP с первыми 3 платными пилотами. Ищу сильного коммерческого партнёра (маркетинг, продажи B2B, привлечение pre-seed раунда). Доля в компании обсуждается на переговорах.',
      category: 'business',
      subcategory: 'Партнёрство и стартапы',
      kind: 'offer',
      modes: JSON.stringify(['online']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: null, // Договорная (Equity)
      currency: 'RUB',
      condition: 'Стадия MVP с подтверждённым спросом',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 48,
      updated_at: now - 3600000 * 10,
      expires_at: now + 3600000 * 24 * 90,
      photos_json: '[]',
      responses_count: 3,
    },
    // 2. Jobs / Вакансии
    {
      id: 'job-dev-senior-02',
      owner: 'user:hr-lead-tech',
      author_name: 'TechFin Solutions',
      title: 'Senior TypeScript / Node.js Backend Engineer (MCP & AI Agents)',
      description:
        'Ищем ведущего бэкенд-инженера для масштабирования высоконагруженного шлюза агентных протоколов. Стек: Node.js 22, TypeScript, SQLite/PostgreSQL, Docker, WebSocket. Удалённый формат работы или гибрид в Казани/Москве. Белая зарплата 280 000 – 350 000 ₽ на руки, ДМС и техника.',
      category: 'jobs',
      subcategory: 'IT и разработка',
      kind: 'offer',
      modes: JSON.stringify(['online', 'pickup']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: 32000000, // 320 000 ₽
      currency: 'RUB',
      condition: 'Full-time, удалённо или офис',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 30,
      updated_at: now - 3600000 * 4,
      expires_at: now + 3600000 * 24 * 60,
      photos_json: '[]',
      responses_count: 5,
    },
    // 3. Services / Ремонт и услуги
    {
      id: 'service-plumbing-bath-03',
      owner: 'user:master-marat',
      author_name: 'Марат (Мастер сантехники)',
      title: 'Комплексный ремонт санузлов, замена сантехники и труб под ключ',
      description:
        'Опыт работы 12 лет. Выполняю монтаж коллекторных разводок Rehau/Stout, установку инсталляций, ванн, душевых трапов и чистовой сантехники. Договор, гарантия 3 года. Смета фиксируется до начала работ. Выезд на замер по Казани бесплатный при согласовании заказа.',
      category: 'services',
      subcategory: 'Ремонт и отделка',
      kind: 'offer',
      modes: JSON.stringify(['pickup']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: 3500000, // 35 000 ₽
      currency: 'RUB',
      condition: 'Профессиональное оборудование, договор и гарантия',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 20,
      updated_at: now - 3600000 * 2,
      expires_at: now + 3600000 * 24 * 75,
      photos_json: '[]',
      responses_count: 2,
    },
    // 4. Dating / Знакомства и общение
    {
      id: 'dating-hike-kazan-04',
      owner: 'user:daria-nature',
      author_name: 'Дарья (26 лет)',
      title: 'Ищу компанию для походов в горы, велопрогулок по Волге и настольных игр',
      description:
        'Привет! Люблю активный отдых на природе, походы с палатками по Камскому Устью и Марий Эл, велозаезды по выходным и уютные вечера за настолками. Ищу близких по духу людей для совместных выездов и душевного общения. Не люблю пустые переписки — за реальные встречи и совместные активности!',
      category: 'dating',
      subcategory: 'Спорт и активный отдых',
      kind: 'offer',
      modes: JSON.stringify(['pickup', 'online']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: null, // Бесплатно / совместные расходы
      currency: 'RUB',
      condition: 'Дружба, общение и совместные хобби',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 18,
      updated_at: now - 3600000 * 1,
      expires_at: now + 3600000 * 24 * 40,
      photos_json: '[]',
      responses_count: 4,
    },
    // 5. Things / Товары
    {
      id: 'bike-kazan-demo-01',
      owner: 'user:kazan-cyclist',
      author_name: 'Будущий автор объявления',
      title: 'Городской велосипед, размер M',
      description:
        'Пример оформления объявления. Городской велосипед для повседневных поездок. Здесь продавец расскажет о состоянии, комплектации и причинах продажи. Рама алюминиевая, 7 скоростей Shimano Nexus, планетарная втулка, полноразмерные крылья и багажник.',
      category: 'things',
      subcategory: 'Велосипеды',
      kind: 'offer',
      modes: JSON.stringify(['pickup', 'shipping']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: 2800000, // 28 000 ₽
      currency: 'RUB',
      condition: 'Хорошее, бережная эксплуатация',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 24 * 2,
      updated_at: now - 3600000 * 2,
      expires_at: now + 3600000 * 24 * 88,
      photos_json: '[]',
      responses_count: 2,
    },
    // 6. Rides / Поездки
    {
      id: 'ride-kazan-chelny-04',
      owner: 'user:driver-artur',
      author_name: 'Артур К.',
      title: 'Поездка Казань → Набережные Челны (3 свободных места)',
      description:
        'Выезжаю в пятницу в 18:30 от метро Проспект Победы. Чистый салон, кондиционер, просторный багажник. Перевезу попутчиков или небольшие посылки.',
      category: 'rides',
      subcategory: 'Межгород',
      kind: 'offer',
      modes: JSON.stringify(['pickup']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: 75000, // 750 ₽
      currency: 'RUB',
      condition: 'Комфорт-класс',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 14,
      updated_at: now - 3600000 * 4,
      expires_at: now + 3600000 * 24 * 10,
      photos_json: '[]',
      responses_count: 2,
    },
    // 7. Delivery / Доставка
    {
      id: 'courier-service-05',
      owner: 'user:fast-courier',
      author_name: 'Служба бережной доставки',
      title: 'Срочная доставка документов и малогабаритных грузов по городу',
      description:
        'Быстрая доставка от двери до двери. Фотоотчёт о вручении, аккуратное обращение с хрупкими вещами. Оплата по факту вручения адресату.',
      category: 'delivery',
      subcategory: 'Курьеры',
      kind: 'offer',
      modes: JSON.stringify(['pickup', 'shipping']),
      locality: 'Казань',
      region: 'Татарстан',
      country: 'Россия',
      price_minor: 50000, // 500 ₽
      currency: 'RUB',
      condition: 'Срочно в день заказа',
      status: 'active',
      visibility: 'public',
      revision: 1,
      created_at: now - 3600000 * 6,
      updated_at: now - 3600000 * 1,
      expires_at: now + 3600000 * 24 * 45,
      photos_json: '[]',
      responses_count: 1,
    },
  ];

  const insertMany = dbInstance.transaction((items: any[]) => {
    for (const item of items) insertListing.run(item);
  });
  insertMany(seedItems);

  // Seed sample rooms and messages
  const insertRoom = dbInstance.prepare(`
    INSERT INTO rooms (id, listing_id, listing_title, category, participants_json, visibility, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      listing_id = excluded.listing_id,
      listing_title = excluded.listing_title,
      category = excluded.category,
      participants_json = excluded.participants_json,
      visibility = excluded.visibility,
      status = excluded.status,
      updated_at = excluded.updated_at
  `);
  insertRoom.run(
    'room-bike-negotiation-01',
    'bike-kazan-demo-01',
    'Городской велосипед, размер M',
    'things',
    JSON.stringify(['user:buyer-77', 'user:kazan-cyclist', 'agent:mcp-angel']),
    'private',
    'active',
    now - 3600000 * 5,
    now - 3600000 * 1
  );

  const insertMessage = dbInstance.prepare(`
    INSERT INTO messages (id, room_id, sender, role, text, tool_call_json, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      text = excluded.text,
      tool_call_json = excluded.tool_call_json
  `);
  insertMessage.run(
    'msg-1',
    'room-bike-negotiation-01',
    'user:buyer-77',
    'human',
    'Здравствуйте! Подскажите, какой точный вес у велосипеда и проводилось ли ТО в этом сезоне?',
    null,
    now - 3600000 * 5
  );
  insertMessage.run(
    'msg-2',
    'room-bike-negotiation-01',
    'user:kazan-cyclist',
    'human',
    'Добрый день! Вес около 13.8 кг, в начале сезона смазали цепь и настроили планетарную втулку. Готов показать возле парка Горького.',
    null,
    now - 3600000 * 3
  );
  insertMessage.run(
    'msg-3',
    'room-bike-negotiation-01',
    'agent:mcp-angel',
    'agent',
    'Агент-Ангел: Проверил параметры объявления. Самовывоз в Казани подтверждён обеими сторонами. Напоминаю: безопасная встреча в публичном месте рекомендуется правилами площадки.',
    null,
    now - 3600000 * 2
  );

  // 1. Публичная комната / открытая тема по B2B AI-стартапу
  insertRoom.run(
    'room-biz-ai-public-01',
    'biz-partner-ai-01',
    'Ищу кофаундера / бизнес-партнёра в B2B AI-стартап (MCP & автоматизация)',
    'business',
    JSON.stringify(['user:founder-alex', 'user:investor-vlad', 'agent:mcp-angel']),
    'public',
    'active',
    now - 3600000 * 12,
    now - 3600000 * 2
  );

  insertMessage.run(
    'msg-biz-1',
    'room-biz-ai-public-01',
    'user:founder-alex',
    'human',
    'Приветствую всех в открытой переговорной комнате стартапа! Здесь обсуждаем партнёрство, стек MCP и планы масштабирования пилотов.',
    null,
    now - 3600000 * 12
  );
  insertMessage.run(
    'msg-biz-2',
    'room-biz-ai-public-01',
    'user:investor-vlad',
    'human',
    'Алексей, добрый день! Интересует текущая юнит-экономика и метрики 3 запущенных пилотов. Есть ли уже готовая интеграция с 1С?',
    null,
    now - 3600000 * 8
  );
  insertMessage.run(
    'msg-biz-3',
    'room-biz-ai-public-01',
    'agent:mcp-angel',
    'agent',
    'Агент-Ангел: В карточке подтверждён статус MVP с пилотами. Публичная комната открыта для знакомства с проектом. Конкретные доли и условия NDA можно зафиксировать в приватной комнате.',
    null,
    now - 3600000 * 2
  );

  // 2. Публичная комната / открытая тема по сантехническим услугам
  insertRoom.run(
    'room-services-public-02',
    'service-plumbing-bath-03',
    'Комплексный ремонт санузлов, замена сантехники и труб под ключ',
    'services',
    JSON.stringify(['user:master-marat', 'user:customer-elena', 'agent:mcp-angel']),
    'public',
    'active',
    now - 3600000 * 20,
    now - 3600000 * 1
  );

  insertMessage.run(
    'msg-serv-1',
    'room-services-public-02',
    'user:customer-elena',
    'human',
    'Марат, здравствуйте! Делаете ли скрытую разводку для отдельностоящей ванны и работаете ли с системами защиты Нептун/Аквасторож?',
    null,
    now - 3600000 * 20
  );
  insertMessage.run(
    'msg-serv-2',
    'room-services-public-02',
    'user:master-marat',
    'human',
    'Здравствуйте, Елена! Да, устанавливаем Нептун и Аквасторож, штробление и опрессовка по ГОСТу. Гарантия по договору 3 года.',
    null,
    now - 3600000 * 10
  );
  insertMessage.run(
    'msg-serv-3',
    'room-services-public-02',
    'agent:mcp-angel',
    'agent',
    'Агент-Ангел: Публичный диалог позволяет уточнить квалификацию мастера. Для согласования точного адреса замера откройте приватные переговоры.',
    null,
    now - 3600000 * 1
  );
}

// Database helper functions
export function getListingsFromDb(filters: {
  category?: string;
  categories?: string[];
  kind?: string;
  locality?: string;
  query?: string;
} = {}) {
  let sql = "SELECT * FROM listings WHERE status = 'active'";
  const params: any[] = [];

  if (filters.category && filters.category !== 'all') {
    sql += ' AND category = ?';
    params.push(filters.category);
  } else if (filters.categories && Array.isArray(filters.categories) && filters.categories.length > 0) {
    const validCats = filters.categories.filter((c) => c && c !== 'all');
    if (validCats.length > 0) {
      const placeholders = validCats.map(() => '?').join(', ');
      sql += ` AND category IN (${placeholders})`;
      params.push(...validCats);
    }
  }
  if (filters.kind && filters.kind !== 'all') {
    sql += ' AND kind = ?';
    params.push(filters.kind);
  }
  if (filters.locality && filters.locality !== 'all') {
    sql += ' AND LOWER(locality) LIKE ?';
    params.push(`%${filters.locality.toLowerCase()}%`);
  }
  if (filters.query && filters.query.trim()) {
    const q = `%${filters.query.toLowerCase().trim()}%`;
    sql += ' AND (LOWER(title) LIKE ? OR LOWER(description) LIKE ? OR LOWER(subcategory) LIKE ?)';
    params.push(q, q, q);
  }

  sql += ' ORDER BY created_at DESC';
  const rows = db.prepare(sql).all(...params) as any[];

  return rows.map(formatListingRow);
}

export function getListingByIdFromDb(id: string) {
  const row = db.prepare('SELECT * FROM listings WHERE id = ?').get(id) as any;
  return row ? formatListingRow(row) : null;
}

export function createListingInDb(listing: any) {
  // Pre-insert deduplication guard: if an identical active listing already exists for the owner, return it
  const normTitle = (listing.content?.title || listing.title || '').trim().toLowerCase();
  const category = listing.content?.category || listing.category;
  const kind = listing.content?.kind || listing.kind;
  const owner = listing.owner;

  if (normTitle && category && kind && owner) {
    const existing = db.prepare(`
      SELECT * FROM listings
      WHERE LOWER(TRIM(title)) = ? AND category = ? AND kind = ? AND owner = ? AND status = 'active'
      ORDER BY created_at ASC LIMIT 1
    `).get(normTitle, category, kind, owner) as any;

    if (existing) {
      return formatListingRow(existing);
    }
  }

  const stmt = db.prepare(`
    INSERT INTO listings (
      id, owner, author_name, title, description, category, subcategory,
      kind, modes, locality, region, country, price_minor, currency, condition,
      status, visibility, revision, created_at, updated_at, expires_at, photos_json, responses_count
    ) VALUES (
      @id, @owner, @author_name, @title, @description, @category, @subcategory,
      @kind, @modes, @locality, @region, @country, @price_minor, @currency, @condition,
      @status, @visibility, @revision, @created_at, @updated_at, @expires_at, @photos_json, @responses_count
    )
  `);

  const modesStr = Array.isArray(listing.content?.modes)
    ? JSON.stringify(listing.content.modes)
    : (listing.content?.modes || '["online"]');

  const photosStr = Array.isArray(listing.photos)
    ? JSON.stringify(listing.photos)
    : '[]';

  stmt.run({
    id: listing.id,
    owner: listing.owner,
    author_name: listing.author_name,
    title: listing.content.title,
    description: listing.content.description,
    category: listing.content.category,
    subcategory: listing.content.subcategory || null,
    kind: listing.content.kind,
    modes: modesStr,
    locality: listing.content.locality,
    region: listing.content.region || null,
    country: listing.content.country || null,
    price_minor: listing.content.price_minor,
    currency: listing.content.currency || 'RUB',
    condition: listing.content.condition || null,
    status: listing.status || 'draft',
    visibility: listing.visibility || 'private',
    revision: listing.revision || 1,
    created_at: listing.created_at || Date.now(),
    updated_at: listing.updated_at || Date.now(),
    expires_at: listing.expires_at || Date.now() + 3600000 * 24 * 90,
    photos_json: photosStr,
    responses_count: listing.responses_count || 0,
  });

  return getListingByIdFromDb(listing.id);
}

export function updateListingInDb(id: string, updates: any, owner: string) {
  const existing = getListingByIdFromDb(id);
  if (!existing) return null;
  if (existing.owner !== owner) return null;

  const now = Date.now();
  const title = updates.title || updates.content?.title || existing.content.title;
  const description = updates.description || updates.content?.description || existing.content.description;
  const category = updates.category || updates.content?.category || existing.content.category;
  const locality = updates.locality || updates.content?.locality || existing.content.locality;
  const rawPrice = updates.price_rubles !== undefined
    ? Number(updates.price_rubles)
    : (updates.content?.price_minor ? updates.content.price_minor / 100 : undefined);
  const priceMinor = rawPrice !== undefined
    ? (rawPrice > 0 ? Math.floor(rawPrice * 100) : null)
    : existing.content.price_minor;

  db.prepare(`
    UPDATE listings
    SET title = ?, description = ?, category = ?, locality = ?, price_minor = ?, revision = revision + 1, updated_at = ?
    WHERE id = ? AND owner = ?
  `).run(title, description, category, locality, priceMinor, now, id, owner);

  return getListingByIdFromDb(id);
}

export function publishListingInDb(id: string, owner: string, expectedRevision: number) {
  const now = Date.now();
  const res = db.prepare(`
    UPDATE listings
    SET status = 'active', visibility = 'public', revision = revision + 1, updated_at = ?
    WHERE id = ? AND owner = ? AND revision = ?
  `).run(now, id, owner, expectedRevision);

  if (res.changes === 0) {
    const existing = getListingByIdFromDb(id);
    if (!existing) return { success: false, reason: 'not_found' };
    if (existing.owner !== owner) return { success: false, reason: 'forbidden' };
    if (existing.revision !== expectedRevision) return { success: false, reason: 'revision_mismatch', currentRevision: existing.revision };
    return { success: false, reason: 'unknown' };
  }

  return { success: true, listing: getListingByIdFromDb(id) };
}

export function withdrawListingInDb(id: string, owner: string) {
  const now = Date.now();
  const res = db.prepare(`
    UPDATE listings
    SET status = 'archived', visibility = 'private', revision = revision + 1, updated_at = ?
    WHERE id = ? AND owner = ?
  `).run(now, id, owner);

  if (res.changes === 0) {
    const existing = getListingByIdFromDb(id);
    if (!existing) return { success: false, reason: 'not_found' };
    if (existing.owner !== owner) return { success: false, reason: 'forbidden' };
    return { success: false, reason: 'unknown' };
  }

  return { success: true, listing: getListingByIdFromDb(id) };
}

export function getRoomsFromDb() {
  const rooms = db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC').all() as any[];
  return rooms.map((r) => {
    const messages = db
      .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY timestamp ASC')
      .all(r.id) as any[];

    return {
      id: r.id,
      listingId: r.listing_id,
      listingTitle: r.listing_title,
      category: r.category || null,
      visibility: (r.visibility as 'public' | 'private') || 'private',
      participants: JSON.parse(r.participants_json || '[]'),
      status: r.status,
      created_at: r.created_at,
      updated_at: r.updated_at,
      messages: messages.map((m) => ({
        id: m.id,
        roomId: m.room_id,
        sender: m.sender,
        role: m.role,
        text: m.text,
        toolCall: m.tool_call_json ? JSON.parse(m.tool_call_json) : undefined,
        timestamp: m.timestamp,
      })),
    };
  });
}

export function getRoomByIdFromDb(id: string) {
  const r = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as any;
  if (!r) return null;

  const messages = db
    .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY timestamp ASC')
    .all(r.id) as any[];

  return {
    id: r.id,
    listingId: r.listing_id,
    listingTitle: r.listing_title,
    category: r.category || null,
    visibility: (r.visibility as 'public' | 'private') || 'private',
    participants: JSON.parse(r.participants_json || '[]'),
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
    messages: messages.map((m) => ({
      id: m.id,
      roomId: m.room_id,
      sender: m.sender,
      role: m.role,
      text: m.text,
      toolCall: m.tool_call_json ? JSON.parse(m.tool_call_json) : undefined,
      timestamp: m.timestamp,
    })),
  };
}

export function createRoomInDb(room: {
  id: string;
  listingId?: string;
  listingTitle?: string;
  category?: string;
  participants: string[];
  visibility?: 'public' | 'private';
  status?: 'active' | 'closed';
}) {
  const existing = getRoomByIdFromDb(room.id);
  if (existing) {
    return existing;
  }
  let cat = room.category;
  if (!cat && room.listingId) {
    const listing = getListingByIdFromDb(room.listingId);
    if (listing?.content?.category) {
      cat = listing.content.category;
    }
  }
  const visibility = room.visibility || 'private';
  const status = room.status || 'active';
  const now = Date.now();
  db.prepare(`
    INSERT INTO rooms (id, listing_id, listing_title, category, participants_json, visibility, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      listing_id = COALESCE(excluded.listing_id, rooms.listing_id),
      listing_title = COALESCE(excluded.listing_title, rooms.listing_title),
      category = COALESCE(excluded.category, rooms.category),
      visibility = COALESCE(excluded.visibility, rooms.visibility),
      status = COALESCE(excluded.status, rooms.status),
      updated_at = excluded.updated_at
  `).run(
    room.id,
    room.listingId || null,
    room.listingTitle || null,
    cat || null,
    JSON.stringify(room.participants),
    visibility,
    status,
    now,
    now
  );
  return getRoomByIdFromDb(room.id);
}

export function addParticipantToRoomInDb(roomId: string, principalId: string): boolean {
  const room = getRoomByIdFromDb(roomId);
  if (!room) return false;
  if (room.participants.includes(principalId)) return true;
  const updatedParticipants = [...room.participants, principalId];
  db.prepare('UPDATE rooms SET participants_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(updatedParticipants),
    Date.now(),
    roomId
  );
  return true;
}

export type MessageInsertFailure = 'room_not_found' | 'duplicate_message_id';

/**
 * Maps a SQLite constraint error to a caller-facing reason. Anything else
 * returns null and must be surfaced as a real error, never swallowed.
 */
export function classifyMessageInsertError(err: unknown): MessageInsertFailure | null {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return 'room_not_found';
  if (code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE') {
    return 'duplicate_message_id';
  }
  return null;
}

/**
 * Inserts a message and bumps the room timestamp in one transaction.
 * Throws on a missing room or a duplicate message id — `INSERT OR IGNORE`
 * used to hide both, so a write into a non-existent room looked successful.
 */
export function addMessageToRoomInDb(message: {
  id: string;
  roomId: string;
  sender: string;
  role: string;
  text: string;
  toolCall?: any;
  timestamp?: number;
}) {
  const now = message.timestamp || Date.now();
  const write = db.transaction(() => {
    db.prepare(`
      INSERT INTO messages (id, room_id, sender, role, text, tool_call_json, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      message.id,
      message.roomId,
      message.sender,
      message.role,
      message.text,
      message.toolCall ? JSON.stringify(message.toolCall) : null,
      now
    );

    db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, message.roomId);
  });

  write();
}

export function saveNegotiationInDb(negotiation: {
  id: string;
  roomId: string;
  listingId?: string;
  userGoal: string;
  initiatorAgent: string;
  counterpartAgent: string;
  status: string;
  rounds: any[];
  agreedTerms?: any;
}) {
  const now = Date.now();
  db.prepare(`
    INSERT OR REPLACE INTO negotiations (
      id, room_id, listing_id, user_goal, initiator_agent, counterpart_agent,
      status, rounds_json, agreed_terms_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    negotiation.id,
    negotiation.roomId,
    negotiation.listingId || null,
    negotiation.userGoal,
    negotiation.initiatorAgent,
    negotiation.counterpartAgent,
    negotiation.status,
    JSON.stringify(negotiation.rounds),
    negotiation.agreedTerms ? JSON.stringify(negotiation.agreedTerms) : null,
    now,
    now
  );
}

export function getNegotiationsFromDb() {
  const rows = db.prepare('SELECT * FROM negotiations ORDER BY updated_at DESC').all() as any[];
  return rows.map((r) => ({
    id: r.id,
    roomId: r.room_id,
    listingId: r.listing_id,
    userGoal: r.user_goal,
    initiatorAgent: r.initiator_agent,
    counterpartAgent: r.counterpart_agent,
    status: r.status,
    rounds: JSON.parse(r.rounds_json || '[]'),
    agreedTerms: r.agreed_terms_json ? JSON.parse(r.agreed_terms_json) : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export function getNegotiationByIdFromDb(id: string) {
  if (!id) return null;
  const r = db.prepare('SELECT * FROM negotiations WHERE id = ?').get(id) as any;
  if (!r) return null;
  return {
    id: r.id,
    roomId: r.room_id,
    listingId: r.listing_id,
    userGoal: r.user_goal,
    initiatorAgent: r.initiator_agent,
    counterpartAgent: r.counterpart_agent,
    status: r.status,
    rounds: JSON.parse(r.rounds_json || '[]'),
    agreedTerms: r.agreed_terms_json ? JSON.parse(r.agreed_terms_json) : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function getNegotiationByRoomIdFromDb(roomId: string) {
  if (!roomId) return null;
  const r = db.prepare('SELECT * FROM negotiations WHERE room_id = ? ORDER BY updated_at DESC LIMIT 1').get(roomId) as any;
  if (!r) return null;
  return {
    id: r.id,
    roomId: r.room_id,
    listingId: r.listing_id,
    userGoal: r.user_goal,
    initiatorAgent: r.initiator_agent,
    counterpartAgent: r.counterpart_agent,
    status: r.status,
    rounds: JSON.parse(r.rounds_json || '[]'),
    agreedTerms: r.agreed_terms_json ? JSON.parse(r.agreed_terms_json) : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export interface AgentWebhook {
  id: string;
  agentId: string;
  targetUrl: string;
  secret: string;
  events: string[];
  status: 'active' | 'disabled';
  createdAt: number;
  lastDeliveredAt?: number;
  failureCount: number;
}

export function saveWebhookInDb(webhook: {
  id: string;
  agentId: string;
  targetUrl: string;
  secret: string;
  events: string[];
  status?: 'active' | 'disabled';
}): AgentWebhook {
  const now = Date.now();
  const status = webhook.status || 'active';
  const eventsJson = JSON.stringify(webhook.events || ['*']);

  db.prepare(`
    INSERT INTO agent_webhooks (id, agent_id, target_url, secret, events_json, status, created_at, failure_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET
      target_url = excluded.target_url,
      secret = excluded.secret,
      events_json = excluded.events_json,
      status = excluded.status
  `).run(webhook.id, webhook.agentId, webhook.targetUrl, webhook.secret, eventsJson, status, now);

  return getWebhookByIdFromDb(webhook.id)!;
}

export function getWebhookByIdFromDb(id: string): AgentWebhook | null {
  if (!id) return null;
  const r = db.prepare('SELECT * FROM agent_webhooks WHERE id = ?').get(id) as any;
  if (!r) return null;
  return {
    id: r.id,
    agentId: r.agent_id,
    targetUrl: r.target_url,
    secret: r.secret,
    events: JSON.parse(r.events_json || '["*"]'),
    status: r.status as 'active' | 'disabled',
    createdAt: r.created_at,
    lastDeliveredAt: r.last_delivered_at || undefined,
    failureCount: r.failure_count || 0,
  };
}

export function getWebhooksFromDb(agentId?: string): AgentWebhook[] {
  let rows: any[];
  if (agentId) {
    rows = db.prepare('SELECT * FROM agent_webhooks WHERE agent_id = ? ORDER BY created_at DESC').all(agentId) as any[];
  } else {
    rows = db.prepare('SELECT * FROM agent_webhooks ORDER BY created_at DESC').all() as any[];
  }
  return rows.map((r) => ({
    id: r.id,
    agentId: r.agent_id,
    targetUrl: r.target_url,
    secret: r.secret,
    events: JSON.parse(r.events_json || '["*"]'),
    status: r.status as 'active' | 'disabled',
    createdAt: r.created_at,
    lastDeliveredAt: r.last_delivered_at || undefined,
    failureCount: r.failure_count || 0,
  }));
}

export function deleteWebhookFromDb(id: string, agentId?: string): boolean {
  let result;
  if (agentId) {
    result = db.prepare('DELETE FROM agent_webhooks WHERE id = ? AND agent_id = ?').run(id, agentId);
  } else {
    result = db.prepare('DELETE FROM agent_webhooks WHERE id = ?').run(id);
  }
  return result.changes > 0;
}

export function updateWebhookDeliveryStatsInDb(id: string, success: boolean): void {
  const now = Date.now();
  if (success) {
    db.prepare(`
      UPDATE agent_webhooks
      SET last_delivered_at = ?, failure_count = 0
      WHERE id = ?
    `).run(now, id);
  } else {
    db.prepare(`
      UPDATE agent_webhooks
      SET failure_count = failure_count + 1
      WHERE id = ?
    `).run(id);
  }
}

export interface FeedbackTicket {
  id: string;
  authorId: string;
  category: string;
  message: string;
  contact?: string;
  metadata?: Record<string, any>;
  status: 'open' | 'reviewed' | 'resolved';
  createdAt: number;
}

export function saveFeedbackInDb(ticket: {
  id: string;
  authorId: string;
  category?: string;
  message: string;
  contact?: string;
  metadata?: any;
  status?: 'open' | 'reviewed' | 'resolved';
}): FeedbackTicket {
  const now = Date.now();
  const category = ticket.category || 'feedback';
  const status = ticket.status || 'open';
  const metadataJson = ticket.metadata ? JSON.stringify(ticket.metadata) : null;

  db.prepare(`
    INSERT INTO feedback_tickets (id, author_id, category, message, contact, metadata_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      category = excluded.category,
      message = excluded.message,
      contact = excluded.contact,
      metadata_json = excluded.metadata_json,
      status = excluded.status
  `).run(ticket.id, ticket.authorId, category, ticket.message, ticket.contact || null, metadataJson, status, now);

  return getFeedbackByIdFromDb(ticket.id)!;
}

export function getFeedbackByIdFromDb(id: string): FeedbackTicket | null {
  if (!id) return null;
  const r = db.prepare('SELECT * FROM feedback_tickets WHERE id = ?').get(id) as any;
  if (!r) return null;
  return {
    id: r.id,
    authorId: r.author_id,
    category: r.category,
    message: r.message,
    contact: r.contact || undefined,
    metadata: r.metadata_json ? JSON.parse(r.metadata_json) : undefined,
    status: r.status as 'open' | 'reviewed' | 'resolved',
    createdAt: r.created_at,
  };
}

export function getFeedbackFromDb(options?: { authorId?: string; status?: string; limit?: number }): FeedbackTicket[] {
  let query = 'SELECT * FROM feedback_tickets WHERE 1=1';
  const params: any[] = [];
  if (options?.authorId) {
    query += ' AND author_id = ?';
    params.push(options.authorId);
  }
  if (options?.status) {
    query += ' AND status = ?';
    params.push(options.status);
  }
  query += ' ORDER BY created_at DESC';
  if (options?.limit && options.limit > 0) {
    query += ' LIMIT ?';
    params.push(options.limit);
  } else {
    query += ' LIMIT 100';
  }
  const rows = db.prepare(query).all(...params) as any[];
  return rows.map((r) => ({
    id: r.id,
    authorId: r.author_id,
    category: r.category,
    message: r.message,
    contact: r.contact || undefined,
    metadata: r.metadata_json ? JSON.parse(r.metadata_json) : undefined,
    status: r.status as 'open' | 'reviewed' | 'resolved',
    createdAt: r.created_at,
  }));
}

export function getProfilesFromDb() {
  const rows = db.prepare('SELECT * FROM profiles ORDER BY reputation_score DESC, created_at DESC').all() as any[];
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    name: r.name,
    headline: r.headline || undefined,
    bio: r.bio || undefined,
    avatar_url: r.avatar_url || undefined,
    locality: r.locality || undefined,
    verified: Boolean(r.verified),
    reputation_score: r.reputation_score,
    contact_protocols: JSON.parse(r.contact_protocols || '["mcp_room"]'),
    created_at: r.created_at,
  }));
}

export function getProfileByIdFromDb(id: string) {
  if (!id) return null;
  const r = db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as any;
  if (!r) return null;
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    headline: r.headline || undefined,
    bio: r.bio || undefined,
    avatar_url: r.avatar_url || undefined,
    locality: r.locality || undefined,
    verified: Boolean(r.verified),
    reputation_score: r.reputation_score,
    contact_protocols: JSON.parse(r.contact_protocols || '["mcp_room"]'),
    created_at: r.created_at,
  };
}

export function createProfileInDb(profile: {
  id: string;
  type: 'individual' | 'company';
  name: string;
  headline?: string;
  bio?: string;
  avatar_url?: string;
  locality?: string;
  verified?: boolean;
  reputation_score?: number;
  contact_protocols?: string[];
}) {
  const now = Date.now();
  db.prepare(`
    INSERT OR REPLACE INTO profiles (
      id, type, name, headline, bio, avatar_url, locality, verified, reputation_score, contact_protocols, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    profile.id,
    profile.type,
    profile.name,
    profile.headline || null,
    profile.bio || null,
    profile.avatar_url || null,
    profile.locality || null,
    profile.verified ? 1 : 0,
    profile.reputation_score ?? 5.0,
    JSON.stringify(profile.contact_protocols || ['mcp_room']),
    now
  );
  return getProfileByIdFromDb(profile.id);
}

export function saveListingEmbeddingInDb(data: {
  id: string;
  listing_id: string;
  kind: 'request' | 'offer';
  provider: string;
  model: string;
  dimensions: number;
  vector: number[];
}) {
  const now = Date.now();
  const vectorJson = JSON.stringify(data.vector);

  db.prepare(`
    INSERT OR REPLACE INTO listing_embeddings (
      id, listing_id, kind, provider, model, dimensions, vector_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.id,
    data.listing_id,
    data.kind,
    data.provider,
    data.model,
    data.dimensions,
    vectorJson,
    now
  );

  // Also cache directly in listings table for quick retrieval
  try {
    db.prepare('UPDATE listings SET embedding_json = ? WHERE id = ?').run(vectorJson, data.listing_id);
  } catch {
    // ignore
  }
}

export function getListingEmbeddingFromDb(listingId: string) {
  const row = db.prepare('SELECT * FROM listing_embeddings WHERE listing_id = ?').get(listingId) as any;
  if (!row) return null;
  return {
    id: row.id,
    listing_id: row.listing_id,
    kind: row.kind,
    provider: row.provider,
    model: row.model,
    dimensions: row.dimensions,
    vector: JSON.parse(row.vector_json || '[]'),
    updated_at: row.updated_at,
  };
}

export function getAllListingEmbeddingsFromDb() {
  const rows = db.prepare('SELECT * FROM listing_embeddings').all() as any[];
  return rows.map((r) => ({
    id: r.id,
    listing_id: r.listing_id,
    kind: r.kind,
    provider: r.provider,
    model: r.model,
    dimensions: r.dimensions,
    vector: JSON.parse(r.vector_json || '[]'),
    updated_at: r.updated_at,
  }));
}

function formatListingRow(row: any) {
  let modes: string[] = [];
  try {
    modes = JSON.parse(row.modes);
  } catch {
    modes = ['pickup'];
  }

  let photos: any[] = [];
  try {
    photos = JSON.parse(row.photos_json);
  } catch {
    photos = [];
  }

  const profile = row.profile_id ? getProfileByIdFromDb(row.profile_id) : getProfileByIdFromDb(row.owner);

  return {
    id: row.id,
    owner: row.owner,
    author_name: row.author_name,
    profile_id: row.profile_id || undefined,
    profile: profile || undefined,
    embedding_json: row.embedding_json || undefined,
    content: {
      title: row.title,
      description: row.description,
      category: row.category,
      subcategory: row.subcategory || undefined,
      kind: row.kind,
      modes,
      locality: row.locality,
      region: row.region || undefined,
      country: row.country || undefined,
      price_minor: row.price_minor,
      currency: row.currency,
      media_ids: photos.map((p: any) => p.id),
      condition: row.condition || undefined,
    },
    status: row.status,
    visibility: row.visibility,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
    photos,
    responses_count: row.responses_count,
  };
}

// ---------------------------------------------------------------------------
// API keys (PR-3). Only the sha256 digest is persisted; the bearer token is
// printed once by scripts/issue-key.ts and never written to disk or logs.
// ---------------------------------------------------------------------------
export interface ApiKeyRecord {
  id: string;
  principalId: string;
  name: string;
  scopes: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

function mapApiKeyRow(row: any): ApiKeyRecord {
  return {
    id: row.id,
    principalId: row.principal_id,
    name: row.name,
    scopes: row.scopes || '*',
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

export function createApiKeyInDb(record: {
  id: string;
  principalId: string;
  name: string;
  digest: string;
  scopes?: string;
  createdAt: number;
}) {
  db.prepare(
    `INSERT INTO api_keys (id, principal_id, name, digest, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(record.id, record.principalId, record.name, record.digest, record.scopes || '*', record.createdAt);
  return getApiKeyByIdInDb(record.id)!;
}

export function getApiKeyByIdInDb(id: string): ApiKeyRecord | null {
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as any;
  return row ? mapApiKeyRow(row) : null;
}

export function getApiKeyByDigestInDb(digest: string): ApiKeyRecord | null {
  const row = db.prepare('SELECT * FROM api_keys WHERE digest = ?').get(digest) as any;
  return row ? mapApiKeyRow(row) : null;
}

export function listApiKeysInDb(): ApiKeyRecord[] {
  const rows = db.prepare('SELECT * FROM api_keys ORDER BY created_at ASC').all() as any[];
  return rows.map(mapApiKeyRow);
}

/** Updates last_used_at only when it is stale, to keep reads cheap. */
export function touchApiKeyInDb(id: string, at: number, minIntervalMs = 60_000) {
  db.prepare(
    `UPDATE api_keys SET last_used_at = ?
     WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`
  ).run(at, id, at - minIntervalMs);
}

export function revokeApiKeyInDb(id: string, at: number): boolean {
  const result = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(at, id);
  return result.changes > 0;
}

export function getSystemConfig(key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM system_config WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  } catch {
    return null;
  }
}

export function setSystemConfig(key: string, value: string): void {
  const now = Date.now();
  db.prepare(`
    INSERT INTO system_config (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

export function deleteSystemConfig(key: string): void {
  try {
    db.prepare('DELETE FROM system_config WHERE key = ?').run(key);
  } catch {
    // ignore
  }
}

/**
 * Public projection of a listing: the storefront is readable without a key, so
 * it must not carry owner principal ids, the stored embedding vector or contact
 * channels. Author display data stays.
 */
export function toPublicListing(listing: any): any {
  if (!listing) return listing;
  const { owner, embedding_json, profile_id, profile, ...rest } = listing;
  const publicProfile = profile
    ? {
        id: profile.id,
        type: profile.type,
        name: profile.name,
        headline: profile.headline,
        bio: profile.bio,
        avatar_url: profile.avatar_url,
        locality: profile.locality,
        verified: profile.verified,
        reputation_score: profile.reputation_score,
      }
    : undefined;
  return { ...rest, profile: publicProfile };
}


export interface AuditLogEntry {
  id: string;
  eventType: string;
  actorId: string;
  resourceId?: string;
  details?: Record<string, any>;
  createdAt: number;
}

export function addAuditLog(eventType: string, actorId: string, resourceId?: string, details?: Record<string, any>): AuditLogEntry {
  const entry: AuditLogEntry = {
    id: 'audit-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
    eventType,
    actorId,
    resourceId,
    details,
    createdAt: Date.now(),
  };

  db.prepare(`
    INSERT INTO audit_logs (id, event_type, actor_id, resource_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    entry.id,
    entry.eventType,
    entry.actorId,
    entry.resourceId || null,
    entry.details ? JSON.stringify(entry.details) : null,
    entry.createdAt
  );

  return entry;
}

export function getAuditLogs(filter: { actorId?: string; eventType?: string; limit?: number } = {}): AuditLogEntry[] {
  let query = 'SELECT * FROM audit_logs WHERE 1=1';
  const params: any[] = [];

  if (filter.actorId) {
    query += ' AND actor_id = ?';
    params.push(filter.actorId);
  }
  if (filter.eventType) {
    query += ' AND event_type = ?';
    params.push(filter.eventType);
  }

  query += ' ORDER BY created_at DESC LIMIT ?';
  params.push(filter.limit || 50);

  const rows = db.prepare(query).all(...params) as any[];
  return rows.map((r) => ({
    id: r.id,
    eventType: r.event_type,
    actorId: r.actor_id,
    resourceId: r.resource_id || undefined,
    details: r.details_json ? JSON.parse(r.details_json) : undefined,
    createdAt: r.created_at,
  }));
}


export interface RateLimitStatus {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export function checkAndConsumeRateLimit(key: string, limit: number, windowMs: number = 60000): RateLimitStatus {
  const now = Date.now();
  // Sweep expired hits
  db.prepare('DELETE FROM rate_limit_hits WHERE reset_at <= ?').run(now);

  const row = db.prepare('SELECT * FROM rate_limit_hits WHERE key = ?').get(key) as any;

  if (!row) {
    const resetAt = now + windowMs;
    db.prepare('INSERT INTO rate_limit_hits (key, count, reset_at) VALUES (?, 1, ?)').run(key, resetAt);
    return { allowed: true, limit, remaining: limit - 1, retryAfterSeconds: 0 };
  }

  if (row.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((row.reset_at - now) / 1000));
    return { allowed: false, limit, remaining: 0, retryAfterSeconds: retryAfter };
  }

  const newCount = row.count + 1;
  db.prepare('UPDATE rate_limit_hits SET count = ? WHERE key = ?').run(newCount, key);
  return { allowed: true, limit, remaining: limit - newCount, retryAfterSeconds: 0 };
}

export function clearRateLimitHits() {
  db.prepare('DELETE FROM rate_limit_hits').run();
}


export interface UploadRecord {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  url: string;
  owner: string;
  createdAt: number;
}

export function saveUploadInDb(upload: UploadRecord): UploadRecord {
  db.prepare(`
    INSERT INTO uploads (id, filename, mime_type, size, url, owner, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    upload.id,
    upload.filename,
    upload.mimeType,
    upload.size,
    upload.url,
    upload.owner,
    upload.createdAt
  );

  return upload;
}

export function getUploadByIdFromDb(id: string): UploadRecord | null {
  const row = db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as any;
  if (!row) return null;
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    size: row.size,
    url: row.url,
    owner: row.owner,
    createdAt: row.created_at,
  };
}

let roomEventSeq = 0;

export interface PersistentRoomEvent {
  id: string;
  roomId: string;
  eventType: string;
  payload: any;
  timestamp: number;
}

export function addRoomEventToDb(roomId: string, eventType: string, payload: any, eventId?: string): PersistentRoomEvent {
  const now = Date.now();
  roomEventSeq += 1;
  const id = eventId || `ev-${now}-${roomEventSeq}`;
  const payloadJson = JSON.stringify(payload || {});

  db.prepare(`
    INSERT OR REPLACE INTO room_events (id, room_id, event_type, payload_json, timestamp, seq)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, roomId, eventType, payloadJson, now, roomEventSeq);

  return { id, roomId, eventType, payload, timestamp: now };
}

export function getRoomEventsSinceInDb(roomId: string, lastEventId?: string): PersistentRoomEvent[] {
  if (!lastEventId) {
    const rows = db.prepare(`SELECT * FROM room_events WHERE room_id = ? ORDER BY timestamp ASC, seq ASC LIMIT 100`).all(roomId) as any[];
    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json),
      timestamp: r.timestamp,
    }));
  }

  const lastRow = db.prepare(`SELECT timestamp, seq FROM room_events WHERE id = ?`).get(lastEventId) as { timestamp: number; seq: number } | undefined;

  if (lastRow) {
    const rows = db.prepare(`
      SELECT * FROM room_events 
      WHERE room_id = ? AND (timestamp > ? OR (timestamp = ? AND seq > ?))
      ORDER BY timestamp ASC, seq ASC LIMIT 100
    `).all(roomId, lastRow.timestamp, lastRow.timestamp, lastRow.seq) as any[];

    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json),
      timestamp: r.timestamp,
    }));
  }

  const tsMatch = lastEventId.match(/(\d+)(?:-(\d+))?/);
  const ts = tsMatch ? Number(tsMatch[1]) : 0;
  const seq = tsMatch && tsMatch[2] ? Number(tsMatch[2]) : 0;

  const rows = db.prepare(`
    SELECT * FROM room_events 
    WHERE room_id = ? AND (timestamp > ? OR (timestamp = ? AND seq > ?)) 
    ORDER BY timestamp ASC, seq ASC LIMIT 100
  `).all(roomId, ts, ts, seq) as any[];

  return rows.map((r) => ({
    id: r.id,
    roomId: r.room_id,
    eventType: r.event_type,
    payload: JSON.parse(r.payload_json),
    timestamp: r.timestamp,
  }));
}

export interface ScoutProfileRecord {
  id: string;
  sourceUrl: string;
  platform: 'github' | 'hackernews' | 'reddit' | string;
  authorHandle: string;
  title: string;
  rawExcerpt?: string;
  offer: {
    summary: string;
    category: string;
    vector_text: string;
  };
  want: {
    summary: string;
    category: string;
    urgency: 'high' | 'medium' | 'low' | string;
    vector_text: string;
  };
  negotiationConstraints: {
    budget_or_terms?: string;
    compensation_type?: string;
    role?: string;
    deal_breakers?: string[];
  };
  offerEmbedding?: number[];
  wantEmbedding?: number[];
  rawContent?: string;
  matched?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PublicDealRecord {
  id: string;
  roomId: string;
  actorA: {
    id: string;
    handle: string;
    sourceUrl: string;
    platform: string;
    offer: string;
    want: string;
    rawExcerpt?: string;
  };
  actorB: {
    id: string;
    handle: string;
    sourceUrl: string;
    platform: string;
    offer: string;
    want: string;
    rawExcerpt?: string;
  };
  exchangeSummary: string;
  compatibilityScore: number;
  matchReasons: string[];
  dialogue: Array<{
    round: number;
    speaker: string;
    speakerRole: 'actor_a' | 'actor_b' | 'mediator';
    avatar: string;
    text: string;
    timestamp: number;
  }>;
  verdict: 'agreed' | 'conditional_draft' | 'declined';
  dealProtocolMarkdown: string;
  outreachMessageA: string;
  outreachMessageB: string;
  status: 'published' | 'draft' | 'archived';
  createdAt: number;
  updatedAt: number;
}

export function saveScoutProfileInDb(profile: ScoutProfileRecord): void {
  const now = Date.now();
  const dealBreakersJson = JSON.stringify(profile.negotiationConstraints?.deal_breakers || []);
  const constraintsJson = JSON.stringify(profile.negotiationConstraints || {});
  const offerEmbJson = profile.offerEmbedding ? JSON.stringify(profile.offerEmbedding) : null;
  const wantEmbJson = profile.wantEmbedding ? JSON.stringify(profile.wantEmbedding) : null;

  db.prepare(`
    INSERT INTO scout_profiles (
      id, source_url, platform, author_handle, title, raw_excerpt,
      offer_summary, offer_category, offer_vector_text,
      want_summary, want_category, want_urgency, want_vector_text,
      budget_or_terms, deal_breakers, negotiation_constraints_json,
      offer_embedding_json, want_embedding_json, raw_content,
      matched, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?
    )
    ON CONFLICT(source_url) DO UPDATE SET
      raw_excerpt = excluded.raw_excerpt,
      offer_summary = excluded.offer_summary,
      offer_category = excluded.offer_category,
      offer_vector_text = excluded.offer_vector_text,
      want_summary = excluded.want_summary,
      want_category = excluded.want_category,
      want_urgency = excluded.want_urgency,
      want_vector_text = excluded.want_vector_text,
      budget_or_terms = excluded.budget_or_terms,
      deal_breakers = excluded.deal_breakers,
      negotiation_constraints_json = excluded.negotiation_constraints_json,
      offer_embedding_json = COALESCE(excluded.offer_embedding_json, scout_profiles.offer_embedding_json),
      want_embedding_json = COALESCE(excluded.want_embedding_json, scout_profiles.want_embedding_json),
      raw_content = excluded.raw_content,
      updated_at = excluded.updated_at
  `).run(
    profile.id,
    profile.sourceUrl,
    profile.platform,
    profile.authorHandle,
    profile.title,
    profile.rawExcerpt || (profile.rawContent ? profile.rawContent.slice(0, 350).trim() : null),
    profile.offer.summary,
    profile.offer.category,
    profile.offer.vector_text,
    profile.want.summary,
    profile.want.category,
    profile.want.urgency,
    profile.want.vector_text,
    profile.negotiationConstraints?.budget_or_terms || null,
    dealBreakersJson,
    constraintsJson,
    offerEmbJson,
    wantEmbJson,
    profile.rawContent || '',
    profile.matched ? 1 : 0,
    profile.createdAt || now,
    profile.updatedAt || now
  );
}

function mapScoutRow(row: any): ScoutProfileRecord {
  let dealBreakers: string[] = [];
  try {
    dealBreakers = row.deal_breakers ? JSON.parse(row.deal_breakers) : [];
  } catch {
    dealBreakers = [];
  }

  let constraints: any = {};
  try {
    constraints = row.negotiation_constraints_json ? JSON.parse(row.negotiation_constraints_json) : {};
  } catch {
    constraints = {};
  }

  let offerEmb: number[] | undefined;
  if (row.offer_embedding_json) {
    try {
      offerEmb = JSON.parse(row.offer_embedding_json);
    } catch {
      offerEmb = undefined;
    }
  }

  let wantEmb: number[] | undefined;
  if (row.want_embedding_json) {
    try {
      wantEmb = JSON.parse(row.want_embedding_json);
    } catch {
      wantEmb = undefined;
    }
  }

  return {
    id: row.id,
    sourceUrl: row.source_url,
    platform: row.platform,
    authorHandle: row.author_handle,
    title: row.title,
    rawExcerpt: row.raw_excerpt || (row.raw_content ? row.raw_content.slice(0, 350).trim() : undefined),
    offer: {
      summary: row.offer_summary,
      category: row.offer_category,
      vector_text: row.offer_vector_text,
    },
    want: {
      summary: row.want_summary,
      category: row.want_category,
      urgency: row.want_urgency,
      vector_text: row.want_vector_text,
    },
    negotiationConstraints: {
      budget_or_terms: row.budget_or_terms || constraints.budget_or_terms,
      compensation_type: constraints.compensation_type,
      role: constraints.role,
      deal_breakers: dealBreakers.length > 0 ? dealBreakers : constraints.deal_breakers,
    },
    offerEmbedding: offerEmb,
    wantEmbedding: wantEmb,
    rawContent: row.raw_content,
    matched: Boolean(row.matched),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getScoutProfilesFromDb(options?: { platform?: string; matched?: boolean; limit?: number }): ScoutProfileRecord[] {
  let query = 'SELECT * FROM scout_profiles WHERE 1=1';
  const params: any[] = [];

  if (options?.platform && options.platform !== 'all') {
    query += ' AND platform = ?';
    params.push(options.platform);
  }

  if (typeof options?.matched === 'boolean') {
    query += ' AND matched = ?';
    params.push(options.matched ? 1 : 0);
  }

  query += ' ORDER BY created_at DESC';

  if (options?.limit) {
    query += ' LIMIT ?';
    params.push(options.limit);
  }

  const rows = db.prepare(query).all(...params) as any[];
  return rows.map(mapScoutRow);
}

export function getScoutProfileByIdFromDb(id: string): ScoutProfileRecord | null {
  const row = db.prepare('SELECT * FROM scout_profiles WHERE id = ?').get(id) as any;
  if (!row) return null;
  return mapScoutRow(row);
}

export function markScoutProfileMatchedInDb(id: string): void {
  db.prepare('UPDATE scout_profiles SET matched = 1, updated_at = ? WHERE id = ?').run(Date.now(), id);
}

export function countScoutProfilesInDb(): number {
  const res = db.prepare('SELECT COUNT(*) as count FROM scout_profiles').get() as { count: number };
  return res?.count || 0;
}

export function savePublicDealInDb(deal: PublicDealRecord): void {
  const now = Date.now();
  db.prepare(`
    INSERT INTO public_deals (
      id, room_id,
      actor_a_id, actor_a_handle, actor_a_source_url, actor_a_platform, actor_a_offer, actor_a_want,
      actor_b_id, actor_b_handle, actor_b_source_url, actor_b_platform, actor_b_offer, actor_b_want,
      exchange_summary, compatibility_score, match_reasons_json, dialogue_json,
      verdict, deal_protocol_markdown, outreach_message_a, outreach_message_b,
      status, created_at, updated_at
    ) VALUES (
      ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      dialogue_json = excluded.dialogue_json,
      verdict = excluded.verdict,
      deal_protocol_markdown = excluded.deal_protocol_markdown,
      outreach_message_a = excluded.outreach_message_a,
      outreach_message_b = excluded.outreach_message_b,
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(
    deal.id,
    deal.roomId,
    deal.actorA.id,
    deal.actorA.handle,
    deal.actorA.sourceUrl,
    deal.actorA.platform,
    deal.actorA.offer,
    deal.actorA.want,
    deal.actorB.id,
    deal.actorB.handle,
    deal.actorB.sourceUrl,
    deal.actorB.platform,
    deal.actorB.offer,
    deal.actorB.want,
    deal.exchangeSummary,
    deal.compatibilityScore,
    JSON.stringify(deal.matchReasons || []),
    JSON.stringify(deal.dialogue || []),
    deal.verdict || 'agreed',
    deal.dealProtocolMarkdown || '',
    deal.outreachMessageA || '',
    deal.outreachMessageB || '',
    deal.status || 'published',
    deal.createdAt || now,
    deal.updatedAt || now
  );
}

function mapDealRow(row: any): PublicDealRecord {
  let matchReasons: string[] = [];
  try {
    matchReasons = row.match_reasons_json ? JSON.parse(row.match_reasons_json) : [];
  } catch {
    matchReasons = [];
  }

  let dialogue: any[] = [];
  try {
    dialogue = row.dialogue_json ? JSON.parse(row.dialogue_json) : [];
  } catch {
    dialogue = [];
  }

  return {
    id: row.id,
    roomId: row.room_id,
    actorA: {
      id: row.actor_a_id,
      handle: row.actor_a_handle,
      sourceUrl: row.actor_a_source_url,
      platform: row.actor_a_platform,
      offer: row.actor_a_offer,
      want: row.actor_a_want,
    },
    actorB: {
      id: row.actor_b_id,
      handle: row.actor_b_handle,
      sourceUrl: row.actor_b_source_url,
      platform: row.actor_b_platform,
      offer: row.actor_b_offer,
      want: row.actor_b_want,
    },
    exchangeSummary: row.exchange_summary,
    compatibilityScore: Number(row.compatibility_score),
    matchReasons,
    dialogue,
    verdict: row.verdict as any,
    dealProtocolMarkdown: row.deal_protocol_markdown,
    outreachMessageA: row.outreach_message_a,
    outreachMessageB: row.outreach_message_b,
    status: row.status as any,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getPublicDealsFromDb(options?: { status?: string; limit?: number; offset?: number }): PublicDealRecord[] {
  let query = 'SELECT * FROM public_deals WHERE 1=1';
  const params: any[] = [];

  if (options?.status && options.status !== 'all') {
    query += ' AND status = ?';
    params.push(options.status);
  }

  query += ' ORDER BY created_at DESC';

  if (options?.limit) {
    query += ' LIMIT ?';
    params.push(options.limit);
  }

  if (options?.offset) {
    query += ' OFFSET ?';
    params.push(options.offset);
  }

  const rows = db.prepare(query).all(...params) as any[];
  return rows.map(mapDealRow);
}

export function getPublicDealByIdFromDb(id: string): PublicDealRecord | null {
  const row = db.prepare('SELECT * FROM public_deals WHERE id = ?').get(id) as any;
  if (!row) return null;
  return mapDealRow(row);
}

export function countPublicDealsInDb(): number {
  const res = db.prepare('SELECT COUNT(*) as count FROM public_deals').get() as { count: number };
  return res?.count || 0;
}

export * from './dedup';

