import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { DEFAULT_BOOTH_CONFIG } from './defaults.mjs';

export const nowIso = () => new Date().toISOString();

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

function tableExists(db, table) {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));
}

export function openDatabase(databasePath = './data/photobooth.sqlite') {
  if (databasePath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');

  migrateDatabase(db);
  return db;
}

export function migrateDatabase(db) {
  let currentVersion = db.pragma('user_version', { simple: true });

  if (currentVersion < 1) {
    const runMigrationV1 = db.transaction(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS booths (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL DEFAULT '{}',
        status_json TEXT NOT NULL DEFAULT '{}',
        last_seen_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS global_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS frame_categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        price_satang INTEGER NOT NULL CHECK(price_satang >= 0),
        extra_print_enabled INTEGER NOT NULL DEFAULT 1,
        extra_print_price_satang INTEGER NOT NULL DEFAULT 5000 CHECK(extra_print_price_satang >= 0),
        max_extra_prints INTEGER NOT NULL DEFAULT 5 CHECK(max_extra_prints >= 0 AND max_extra_prints <= 20),
        sort_order INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS frames (
        id TEXT PRIMARY KEY,
        category_id TEXT NOT NULL REFERENCES frame_categories(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        overlay_path TEXT NOT NULL DEFAULT '',
        thumbnail_path TEXT NOT NULL DEFAULT '',
        canvas_width INTEGER NOT NULL DEFAULT 600 CHECK(canvas_width >= 200 AND canvas_width <= 6000),
        canvas_height INTEGER NOT NULL DEFAULT 1800 CHECK(canvas_height >= 200 AND canvas_height <= 6000),
        slots_json TEXT NOT NULL DEFAULT '[]',
        booth_ids_json TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vouchers (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        discount_type TEXT NOT NULL CHECK(discount_type IN ('free', 'fixed', 'percent')),
        discount_value INTEGER NOT NULL DEFAULT 0 CHECK(discount_value >= 0),
        max_uses INTEGER CHECK(max_uses IS NULL OR max_uses >= 1),
        used_count INTEGER NOT NULL DEFAULT 0 CHECK(used_count >= 0),
        valid_from TEXT,
        valid_until TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        category_id TEXT REFERENCES frame_categories(id) ON DELETE SET NULL,
        extra_prints INTEGER NOT NULL DEFAULT 0 CHECK(extra_prints >= 0),
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unused' CHECK(status IN ('unused', 'redeemed', 'revoked')),
        redeemed_order_id TEXT,
        redeemed_at TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        booth_id TEXT NOT NULL REFERENCES booths(id),
        category_id TEXT REFERENCES frame_categories(id),
        frame_id TEXT REFERENCES frames(id),
        offer_id TEXT,
        base_amount INTEGER NOT NULL DEFAULT 0,
        extra_prints INTEGER NOT NULL DEFAULT 0,
        extra_print_amount INTEGER NOT NULL DEFAULT 0,
        discount_amount INTEGER NOT NULL DEFAULT 0,
        amount INTEGER NOT NULL CHECK(amount >= 0),
        currency TEXT NOT NULL DEFAULT 'thb',
        payment_method TEXT NOT NULL DEFAULT 'promptpay' CHECK(payment_method IN ('promptpay', 'voucher_free', 'ticket')),
        voucher_id TEXT REFERENCES vouchers(id),
        ticket_id TEXT REFERENCES tickets(id),
        checkout_session_id TEXT UNIQUE,
        payment_intent_id TEXT UNIQUE,
        payment_status TEXT NOT NULL DEFAULT 'pending' CHECK(payment_status IN ('pending', 'paid', 'failed', 'expired', 'refunded', 'paid_after_cancel')),
        fulfillment_status TEXT NOT NULL DEFAULT 'waiting_payment' CHECK(fulfillment_status IN ('waiting_payment', 'ready', 'capturing', 'completed', 'failed', 'not_started')),
        created_at TEXT NOT NULL,
        paid_at TEXT,
        started_at TEXT,
        completed_at TEXT,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
        booth_id TEXT NOT NULL REFERENCES booths(id),
        frame_id TEXT REFERENCES frames(id),
        download_token TEXT NOT NULL UNIQUE,
        composite_path TEXT NOT NULL,
        gif_path TEXT NOT NULL DEFAULT '',
        photos_json TEXT NOT NULL DEFAULT '[]',
        print_copies INTEGER NOT NULL DEFAULT 1,
        print_status TEXT NOT NULL DEFAULT 'skipped' CHECK(print_status IN ('printed', 'skipped', 'failed')),
        filter_used TEXT NOT NULL DEFAULT 'normal',
        created_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS email_deliveries (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        recipient_email TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('sent', 'failed')),
        error TEXT,
        sent_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stripe_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'processed',
        received_at TEXT NOT NULL
      );
    `);

      // Upgrade legacy v0 tables if migrating an existing SQLite DB
      if (tableExists(db, 'booths')) {
        if (!hasColumn(db, 'booths', 'config_json')) {
          db.exec(`ALTER TABLE booths ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}'`);
        }
        if (!hasColumn(db, 'booths', 'status_json')) {
          db.exec(`ALTER TABLE booths ADD COLUMN status_json TEXT NOT NULL DEFAULT '{}'`);
        }
      }
      if (tableExists(db, 'stripe_events') && !hasColumn(db, 'stripe_events', 'outcome')) {
        db.exec(`ALTER TABLE stripe_events ADD COLUMN outcome TEXT NOT NULL DEFAULT 'processed'`);
      }
      if (tableExists(db, 'orders')) {
        const legacyCols = [
          ['category_id', 'TEXT'],
          ['frame_id', 'TEXT'],
          ['base_amount', 'INTEGER NOT NULL DEFAULT 0'],
          ['extra_prints', 'INTEGER NOT NULL DEFAULT 0'],
          ['extra_print_amount', 'INTEGER NOT NULL DEFAULT 0'],
          ['discount_amount', 'INTEGER NOT NULL DEFAULT 0'],
          ['payment_method', `TEXT NOT NULL DEFAULT 'promptpay'`],
          ['voucher_id', 'TEXT'],
          ['ticket_id', 'TEXT'],
        ];
        for (const [col, def] of legacyCols) {
          if (!hasColumn(db, 'orders', col)) {
            db.exec(`ALTER TABLE orders ADD COLUMN ${col} ${def}`);
          }
        }
      }

      db.exec(`
      CREATE INDEX IF NOT EXISTS orders_booth_created ON orders(booth_id, created_at);
      CREATE INDEX IF NOT EXISTS orders_paid_at ON orders(paid_at);
      CREATE INDEX IF NOT EXISTS orders_pending_created ON orders(created_at) WHERE payment_status = 'pending';
      CREATE INDEX IF NOT EXISTS orders_ready_by_booth ON orders(booth_id, paid_at) WHERE payment_status = 'paid' AND fulfillment_status = 'ready';
      CREATE INDEX IF NOT EXISTS frames_category_sort ON frames(category_id, sort_order);
      CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
    `);

      db.prepare(`INSERT OR IGNORE INTO global_settings (key, value_json, updated_at) VALUES (?, ?, ?)`).run(
        'booth_config',
        JSON.stringify(DEFAULT_BOOTH_CONFIG),
        nowIso(),
      );

      db.pragma('user_version = 1');
    });

    runMigrationV1();
    currentVersion = 1;
  }

  if (currentVersion < 2) {
    const runMigrationV2 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS releases (
          id TEXT PRIMARY KEY,
          platform TEXT NOT NULL DEFAULT 'windows' CHECK(platform IN ('windows')),
          channel TEXT NOT NULL DEFAULT 'stable' CHECK(channel IN ('stable', 'beta')),
          version TEXT NOT NULL,
          commit_sha TEXT,
          sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
          file_name TEXT NOT NULL,
          release_notes TEXT NOT NULL DEFAULT '',
          min_node_version TEXT NOT NULL DEFAULT '22.5.0',
          is_latest INTEGER NOT NULL DEFAULT 0 CHECK(is_latest IN (0, 1)),
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS releases_channel_latest
          ON releases(platform, channel, is_latest, created_at);
      `);

      if (tableExists(db, 'booths')) {
        if (!hasColumn(db, 'booths', 'release_channel')) {
          db.exec(`ALTER TABLE booths ADD COLUMN release_channel TEXT NOT NULL DEFAULT 'stable'`);
        }
        if (!hasColumn(db, 'booths', 'target_release_id')) {
          db.exec(`ALTER TABLE booths ADD COLUMN target_release_id TEXT`);
        }
      }

      db.pragma('user_version = 2');
    });

    runMigrationV2();
    currentVersion = 2;
  }

  if (currentVersion < 3) {
    const runMigrationV3 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS owners (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          shop_name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended')),
          created_at TEXT NOT NULL,
          last_login_at TEXT
        );

        CREATE TABLE IF NOT EXISTS activation_codes (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          note TEXT NOT NULL DEFAULT '',
          max_booths INTEGER NOT NULL DEFAULT 1 CHECK(max_booths >= 1 AND max_booths <= 100),
          used_booths INTEGER NOT NULL DEFAULT 0 CHECK(used_booths >= 0),
          owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
          expires_at TEXT,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
          created_at TEXT NOT NULL
        );
      `);

      const ownerTables = ['booths', 'frame_categories', 'vouchers', 'tickets'];
      for (const tbl of ownerTables) {
        if (tableExists(db, tbl) && !hasColumn(db, tbl, 'owner_id')) {
          db.exec(`ALTER TABLE ${tbl} ADD COLUMN owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL`);
        }
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS booths_owner_id ON booths(owner_id);
        CREATE INDEX IF NOT EXISTS categories_owner_id ON frame_categories(owner_id);
        CREATE INDEX IF NOT EXISTS vouchers_owner_id ON vouchers(owner_id);
        CREATE INDEX IF NOT EXISTS tickets_owner_id ON tickets(owner_id);
        CREATE INDEX IF NOT EXISTS activation_codes_owner_id ON activation_codes(owner_id);
      `);

      db.pragma('user_version = 3');
    });

    runMigrationV3();
    currentVersion = 3;
  }

  if (currentVersion < 4) {
    const runMigrationV4 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS booth_events (
          id TEXT PRIMARY KEY,
          booth_id TEXT NOT NULL REFERENCES booths(id) ON DELETE CASCADE,
          owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
          category TEXT NOT NULL CHECK(category IN ('printer', 'camera', 'payment', 'network', 'kiosk_ui', 'ota', 'ux_funnel', 'system')),
          severity TEXT NOT NULL CHECK(severity IN ('info', 'warn', 'error', 'critical')),
          code TEXT NOT NULL,
          message TEXT NOT NULL DEFAULT '',
          order_id TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          occurred_at TEXT NOT NULL,
          received_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS booth_events_booth_time ON booth_events(booth_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS booth_events_owner_time ON booth_events(owner_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS booth_events_cat_sev_time ON booth_events(category, severity, occurred_at DESC);

        CREATE TABLE IF NOT EXISTS booth_incidents (
          id TEXT PRIMARY KEY,
          booth_id TEXT NOT NULL REFERENCES booths(id) ON DELETE CASCADE,
          owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
          category TEXT NOT NULL CHECK(category IN ('printer', 'camera', 'payment', 'network', 'kiosk_ui', 'ota', 'ux_funnel', 'system')),
          severity TEXT NOT NULL CHECK(severity IN ('info', 'warn', 'error', 'critical')),
          code TEXT NOT NULL,
          title TEXT NOT NULL,
          message TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'acknowledged', 'resolved')),
          occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK(occurrence_count >= 1),
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          last_alerted_at TEXT,
          resolved_at TEXT,
          resolved_by TEXT,
          resolution_note TEXT NOT NULL DEFAULT ''
        );

        CREATE INDEX IF NOT EXISTS booth_incidents_status_time ON booth_incidents(status, last_seen_at DESC);
        CREATE INDEX IF NOT EXISTS booth_incidents_booth_code ON booth_incidents(booth_id, code, status);
        CREATE INDEX IF NOT EXISTS booth_incidents_owner_status ON booth_incidents(owner_id, status, last_seen_at DESC);

        CREATE TABLE IF NOT EXISTS alert_settings (
          scope_key TEXT PRIMARY KEY,
          owner_id TEXT REFERENCES owners(id) ON DELETE CASCADE,
          line_channel_token TEXT NOT NULL DEFAULT '',
          line_target_id TEXT NOT NULL DEFAULT '',
          pushover_app_token TEXT NOT NULL DEFAULT '',
          pushover_user_key TEXT NOT NULL DEFAULT '',
          ntfy_url TEXT NOT NULL DEFAULT '',
          notify_hardware INTEGER NOT NULL DEFAULT 1 CHECK(notify_hardware IN (0, 1)),
          notify_offline INTEGER NOT NULL DEFAULT 1 CHECK(notify_offline IN (0, 1)),
          notify_payment INTEGER NOT NULL DEFAULT 1 CHECK(notify_payment IN (0, 1)),
          notify_paper_low INTEGER NOT NULL DEFAULT 1 CHECK(notify_paper_low IN (0, 1)),
          cooldown_minutes INTEGER NOT NULL DEFAULT 15 CHECK(cooldown_minutes >= 1 AND cooldown_minutes <= 1440),
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('superadmin', 'owner')),
          owner_id TEXT REFERENCES owners(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          user_agent TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );

        CREATE INDEX IF NOT EXISTS push_subscriptions_scope ON push_subscriptions(scope_key);
      `);

      db.pragma('user_version = 4');
    });

    runMigrationV4();
  }

  if (currentVersion < 5) {
    const runMigrationV5 = db.transaction(() => {
      if (!hasColumn(db, 'booths', 'location')) {
        db.exec(`ALTER TABLE booths ADD COLUMN location TEXT NOT NULL DEFAULT ''`);
      }
      if (!hasColumn(db, 'sessions', 'portal_views')) {
        db.exec(`ALTER TABLE sessions ADD COLUMN portal_views INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, 'sessions', 'download_count')) {
        db.exec(`ALTER TABLE sessions ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, 'sessions', 'email_sent_count')) {
        db.exec(`ALTER TABLE sessions ADD COLUMN email_sent_count INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, 'sessions', 'last_downloaded_at')) {
        db.exec(`ALTER TABLE sessions ADD COLUMN last_downloaded_at TEXT`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS security_snapshots (
          id TEXT PRIMARY KEY,
          booth_id TEXT NOT NULL REFERENCES booths(id) ON DELETE CASCADE,
          owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
          trigger TEXT NOT NULL CHECK(trigger IN ('session_start', 'payment_abandoned', 'idle_timeout')),
          order_id TEXT,
          frame_id TEXT,
          image_path TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS security_snapshots_expires ON security_snapshots(expires_at);
        CREATE INDEX IF NOT EXISTS security_snapshots_booth_time ON security_snapshots(booth_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS security_snapshots_owner_time ON security_snapshots(owner_id, created_at DESC);
      `);

      db.pragma('user_version = 5');
    });

    runMigrationV5();
  }

  if (currentVersion < 6) {
    const runMigrationV6 = db.transaction(() => {
      if (!hasColumn(db, 'booths', 'target_release_emergency')) {
        db.exec(`ALTER TABLE booths ADD COLUMN target_release_emergency INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, 'booths', 'ota_status')) {
        db.exec(
          `ALTER TABLE booths ADD COLUMN ota_status TEXT NOT NULL DEFAULT 'idle' CHECK(ota_status IN ('idle', 'queued', 'downloading', 'verifying', 'restarting', 'succeeded', 'rolled_back', 'failed'))`,
        );
      }
      if (!hasColumn(db, 'booths', 'ota_error')) {
        db.exec(`ALTER TABLE booths ADD COLUMN ota_error TEXT NOT NULL DEFAULT ''`);
      }
      if (!hasColumn(db, 'booths', 'ota_updated_at')) {
        db.exec(`ALTER TABLE booths ADD COLUMN ota_updated_at TEXT`);
      }

      db.pragma('user_version = 6');
    });

    runMigrationV6();
  }

  if (currentVersion < 7) {
    const runMigrationV7 = db.transaction(() => {
      if (!hasColumn(db, 'booths', 'ota_progress')) {
        db.exec(`ALTER TABLE booths ADD COLUMN ota_progress INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, 'booths', 'ota_message')) {
        db.exec(`ALTER TABLE booths ADD COLUMN ota_message TEXT NOT NULL DEFAULT ''`);
      }

      db.pragma('user_version = 7');
    });

    runMigrationV7();
  }

  if (currentVersion < 8) {
    const runMigrationV8 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS booth_remote_commands (
          id TEXT PRIMARY KEY,
          booth_id TEXT NOT NULL REFERENCES booths(id) ON DELETE CASCADE,
          owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
          command TEXT NOT NULL CHECK (command IN ('close_camera_conflicts', 'repair_ssh', 'restart_kiosk')),
          requested_by_role TEXT NOT NULL DEFAULT 'superadmin',
          requested_by_label TEXT NOT NULL DEFAULT 'admin',
          confirmed INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
          result_ok INTEGER,
          summary TEXT NOT NULL DEFAULT '',
          details_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_booth_remote_commands_booth_created
          ON booth_remote_commands(booth_id, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_booth_remote_commands_pending
          ON booth_remote_commands(booth_id, created_at ASC)
          WHERE status IN ('queued', 'running');
      `);

      db.pragma('user_version = 8');
    });

    runMigrationV8();
  }

  if (currentVersion < 9) {
    const runMigrationV9 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS admin_audit_log (
          id TEXT PRIMARY KEY,
          actor_role TEXT NOT NULL,
          actor_owner_id TEXT REFERENCES owners(id) ON DELETE SET NULL,
          actor_label TEXT NOT NULL DEFAULT '',
          action TEXT NOT NULL,
          resource_type TEXT NOT NULL DEFAULT 'unknown',
          resource_id TEXT,
          details_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_admin_audit_created
          ON admin_audit_log(created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_admin_audit_resource
          ON admin_audit_log(resource_type, resource_id, created_at DESC);
      `);

      db.pragma('user_version = 9');
    });

    runMigrationV9();
  }

  if (currentVersion < 10) {
    const runMigrationV10 = db.transaction(() => {
      if (tableExists(db, 'orders') && !hasColumn(db, 'orders', 'payment_provider')) {
        db.exec(`ALTER TABLE orders ADD COLUMN payment_provider TEXT NOT NULL DEFAULT 'stripe'`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS beam_events (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          outcome TEXT NOT NULL DEFAULT 'processed',
          received_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_beam_events_received
          ON beam_events(received_at DESC);

        CREATE INDEX IF NOT EXISTS idx_orders_payment_provider
          ON orders(payment_provider, payment_status, created_at);
      `);

      db.prepare(`INSERT OR IGNORE INTO global_settings (key, value_json, updated_at) VALUES (?, ?, ?)`).run(
        'payment_provider',
        JSON.stringify({
          provider: 'stripe',
          beamMerchantId: '',
          beamApiKey: '',
          beamWebhookSecret: '',
          beamApiBaseUrl: 'https://api.beamcheckout.com',
          updatedAt: null,
          updatedBy: null,
        }),
        nowIso(),
      );

      db.pragma('user_version = 10');
    });

    runMigrationV10();
  }
}

export const DEFAULT_EMERGENCY_MAINTENANCE = {
  paused: false,
  pausePaymentsOnly: true,
  message: 'ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่',
  updatedAt: null,
  updatedBy: null,
};

export function getEmergencyMaintenance(db) {
  const row = db.prepare(`SELECT value_json FROM global_settings WHERE key = 'emergency_maintenance'`).get();
  if (!row) return { ...DEFAULT_EMERGENCY_MAINTENANCE };
  try {
    const parsed = JSON.parse(row.value_json);
    return {
      paused: Boolean(parsed?.paused),
      pausePaymentsOnly: parsed?.pausePaymentsOnly !== false,
      message:
        typeof parsed?.message === 'string' && parsed.message.trim()
          ? parsed.message.trim().slice(0, 240)
          : DEFAULT_EMERGENCY_MAINTENANCE.message,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      updatedBy: typeof parsed?.updatedBy === 'string' ? parsed.updatedBy : null,
    };
  } catch {
    return { ...DEFAULT_EMERGENCY_MAINTENANCE };
  }
}

export function saveEmergencyMaintenance(db, patch, updatedBy = 'superadmin') {
  const current = getEmergencyMaintenance(db);
  const next = {
    paused: patch?.paused !== undefined ? Boolean(patch.paused) : current.paused,
    pausePaymentsOnly:
      patch?.pausePaymentsOnly !== undefined ? Boolean(patch.pausePaymentsOnly) : current.pausePaymentsOnly,
    message:
      typeof patch?.message === 'string' && patch.message.trim()
        ? patch.message.trim().slice(0, 240)
        : current.message,
    updatedAt: nowIso(),
    updatedBy: String(updatedBy || 'superadmin').slice(0, 80),
  };
  db.prepare(
    `INSERT INTO global_settings (key, value_json, updated_at) VALUES ('emergency_maintenance', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(next), next.updatedAt);
  return next;
}

export function resolveBoothMaintenance(db, booth) {
  const globalState = getEmergencyMaintenance(db);
  let boothOverride = null;
  if (booth?.config_json) {
    try {
      const cfg = typeof booth.config_json === 'string' ? JSON.parse(booth.config_json) : booth.config_json;
      if (cfg?.maintenance && typeof cfg.maintenance === 'object') {
        boothOverride = cfg.maintenance;
      }
    } catch {
      // ignore malformed override
    }
  }
  if (globalState.paused) {
    return {
      paused: true,
      pausePaymentsOnly: globalState.pausePaymentsOnly,
      message: globalState.message,
      scope: 'global',
      updatedAt: globalState.updatedAt,
    };
  }
  if (boothOverride?.paused) {
    return {
      paused: true,
      pausePaymentsOnly: boothOverride.pausePaymentsOnly !== false,
      message:
        typeof boothOverride.message === 'string' && boothOverride.message.trim()
          ? boothOverride.message.trim().slice(0, 240)
          : DEFAULT_EMERGENCY_MAINTENANCE.message,
      scope: 'booth',
      updatedAt: typeof boothOverride.updatedAt === 'string' ? boothOverride.updatedAt : null,
    };
  }
  return {
    paused: false,
    pausePaymentsOnly: globalState.pausePaymentsOnly,
    message: '',
    scope: 'none',
    updatedAt: globalState.updatedAt,
  };
}

export function getGlobalBoothConfig(db) {
  const row = db.prepare(`SELECT value_json FROM global_settings WHERE key = 'booth_config'`).get();
  if (!row) return structuredClone(DEFAULT_BOOTH_CONFIG);
  try {
    return JSON.parse(row.value_json);
  } catch {
    return structuredClone(DEFAULT_BOOTH_CONFIG);
  }
}

export function saveGlobalBoothConfig(db, config) {
  db.prepare(
    `INSERT INTO global_settings (key, value_json, updated_at) VALUES ('booth_config', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(config), nowIso());
}

export function getStoredPaymentProviderConfig(db) {
  const row = db.prepare(`SELECT value_json FROM global_settings WHERE key = 'payment_provider'`).get();
  if (!row) {
    return {
      provider: 'stripe',
      beamMerchantId: '',
      beamApiKey: '',
      beamWebhookSecret: '',
      beamApiBaseUrl: 'https://api.beamcheckout.com',
      updatedAt: null,
      updatedBy: null,
    };
  }
  try {
    const parsed = JSON.parse(row.value_json);
    return {
      provider: parsed?.provider === 'beam' ? 'beam' : 'stripe',
      beamMerchantId: typeof parsed?.beamMerchantId === 'string' ? parsed.beamMerchantId : '',
      beamApiKey: typeof parsed?.beamApiKey === 'string' ? parsed.beamApiKey : '',
      beamWebhookSecret: typeof parsed?.beamWebhookSecret === 'string' ? parsed.beamWebhookSecret : '',
      beamApiBaseUrl:
        typeof parsed?.beamApiBaseUrl === 'string' && parsed.beamApiBaseUrl.trim()
          ? parsed.beamApiBaseUrl.trim()
          : 'https://api.beamcheckout.com',
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      updatedBy: typeof parsed?.updatedBy === 'string' ? parsed.updatedBy : null,
    };
  } catch {
    return {
      provider: 'stripe',
      beamMerchantId: '',
      beamApiKey: '',
      beamWebhookSecret: '',
      beamApiBaseUrl: 'https://api.beamcheckout.com',
      updatedAt: null,
      updatedBy: null,
    };
  }
}

/**
 * Persist payment provider switch + Beam credentials.
 * Empty string patches for secrets mean "keep existing"; use clearBeamApiKey / clearBeamWebhookSecret to wipe.
 */
export function savePaymentProviderConfig(db, patch, updatedBy = 'superadmin') {
  const current = getStoredPaymentProviderConfig(db);
  const nextProvider =
    patch?.provider === 'beam' ? 'beam' : patch?.provider === 'stripe' ? 'stripe' : current.provider;

  let beamApiKey = current.beamApiKey;
  if (patch?.clearBeamApiKey) beamApiKey = '';
  else if (typeof patch?.beamApiKey === 'string' && patch.beamApiKey.trim()) {
    beamApiKey = patch.beamApiKey.trim().slice(0, 512);
  }

  let beamWebhookSecret = current.beamWebhookSecret;
  if (patch?.clearBeamWebhookSecret) beamWebhookSecret = '';
  else if (typeof patch?.beamWebhookSecret === 'string' && patch.beamWebhookSecret.trim()) {
    beamWebhookSecret = patch.beamWebhookSecret.trim().slice(0, 512);
  }

  const next = {
    provider: nextProvider,
    beamMerchantId:
      typeof patch?.beamMerchantId === 'string'
        ? patch.beamMerchantId.trim().slice(0, 120)
        : current.beamMerchantId,
    beamApiKey,
    beamWebhookSecret,
    beamApiBaseUrl:
      typeof patch?.beamApiBaseUrl === 'string' && patch.beamApiBaseUrl.trim()
        ? patch.beamApiBaseUrl.trim().slice(0, 220)
        : current.beamApiBaseUrl,
    updatedAt: nowIso(),
    updatedBy: String(updatedBy || 'superadmin').slice(0, 80),
  };

  db.prepare(
    `INSERT INTO global_settings (key, value_json, updated_at) VALUES ('payment_provider', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(next), next.updatedAt);
  return next;
}
