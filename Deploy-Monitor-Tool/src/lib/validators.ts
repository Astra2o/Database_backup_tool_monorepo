import { z } from "zod";

export const loginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(1, "Password is required"),
});

export const createUserSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  role: z.enum(["admin", "manager"]),
});

export const serviceSchema = z.object({
  origin: z.enum(["reseller_club", "godaddy"]),
  godaddy_account_id: z.coerce.number().nullable().optional(),
  service_type: z.string().min(1, "Service type is required"),
  name: z.string().min(1, "Name is required"),
  creation_date: z.string().optional().nullable(),
  expiry_date: z.string().optional().nullable(),
  deletion_date: z.string().optional().nullable(),
  customer_id: z.string().optional().nullable(),
  order_id: z.string().optional().nullable(),
  status: z.enum(["active", "inactive", "suspended", "pending_delete", "expired"]),
});

export const godaddyAccountSchema = z.object({
  account_name: z.string().min(1, "Account name is required"),
  email: z.string().email("Invalid email address"),
});

export const settingsSchema = z.object({
  expiry_notification_days: z
    .string()
    .min(1, "At least one threshold is required")
    .regex(/^[\d,\s]+$/, "Must be comma-separated numbers"),
  notification_email_recipients: z.string().optional(),
});

// ─── Backup Monitoring Schemas ──────────────────────────────────────

export const serverSchema = z.object({
  server_name: z.string().min(1, "Server name is required").max(255),
  project_label: z.string().max(255).nullable().optional(),
  agent_id: z.coerce.number().nullable().optional(),
  retention_type: z.enum(["use_global", "forever", "keep_last_n", "older_than_days"]),
  retention_value: z.coerce.number().nullable().optional(),
  retention_days: z.coerce
    .number()
    .int()
    .min(1, "Minimum 1 day")
    .max(30, "Maximum 30 days")
    .nullable()
    .optional(),
  is_active: z.boolean().optional().default(true),
});

export const collectorRetentionSchema = z.object({
  retention_daily_days: z.coerce.number().int().min(1).max(30),
  retention_weekly_sundays: z.coerce
    .number()
    .int()
    .refine((v) => [4, 8, 12].includes(v), "Must be 4, 8, or 12"),
  retention_yearly_slots: z.coerce
    .number()
    .int()
    .refine((v) => [12, 24, 36].includes(v), "Must be 12, 24, or 36"),
});

export const collectorInventorySchema = z.object({
  reportedAt: z.string().datetime({ offset: true }),
  entries: z.array(
    z.object({
      backupId: z.string().uuid(),
      serverId: z.coerce.number().int().positive(),
      fileSizeBytes: z.coerce.number().int().nonnegative().nullable().optional(),
      retentionTier: z.enum(["daily", "weekly", "yearly"]).nullable().optional(),
    })
  ),
});

export const serverEngineSchema = z.object({
  server_id: z.coerce.number(),
  engine: z.enum(["mysql", "postgres", "mongo"]),
  host: z.string().min(1, "Host is required").default("localhost"),
  port: z.coerce.number().min(1).max(65535),
  username: z.string().min(1, "Username is required"),
  password: z.string().optional(), // plain password — encrypted before storage; required on create
  auth_options: z.record(z.string(), z.unknown()).nullable().optional(),
  include_databases: z.array(z.string()).nullable().optional(),
  exclude_databases: z.array(z.string()).nullable().optional(),
  is_active: z.boolean().optional().default(true),
  // Operator-supplied CLI tool DIRECTORY override. Blank/undefined =
  // let the agent auto-discover. Forwarded as `tool_paths_hint` on
  // the next push (see `agentenginsideapi.md` §2.2).
  tool_path_hint: z.string().nullable().optional(),
});

export const collectorReorderSchema = z.object({
  collectors: z.array(
    z.object({
      id: z.coerce.number(),
      priority: z.coerce.number(),
    })
  ),
});

export const backupSettingsSchema = z.object({
  backup_schedule_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "Must be HH:MM format"),
  backup_window_minutes: z.coerce.number().min(30).max(1440),
  backup_max_concurrent: z.coerce.number().min(1).max(500),
  backup_temp_dir: z.string().min(1),
  backup_failover_timeout_minutes: z.coerce.number().min(1).max(120),
  backup_chunk_size_bytes: z.coerce.number().min(1048576).max(104857600),
  backup_collector_offline_threshold_seconds: z.coerce.number().min(30).max(600),
  backup_alert_recipients: z.string().optional(),
  backup_alert_on_job_failure: z.coerce.boolean(),
  backup_alert_on_partial: z.coerce.boolean(),
  backup_alert_on_delivery_failure: z.coerce.boolean(),
  backup_send_daily_report: z.coerce.boolean(),
  backup_daily_report_time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "Must be HH:MM format"),
});
