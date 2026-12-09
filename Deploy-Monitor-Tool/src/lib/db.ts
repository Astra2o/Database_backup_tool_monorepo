import mysql from "mysql2/promise";

/**
 * Shared MySQL pool.
 *
 * Timezone handling:
 *   - `timezone: "+00:00"` tells mysql2 that DATETIME values coming back
 *     from the server are UTC, so the resulting JavaScript `Date`
 *     represents the correct instant. ISO strings sent to the browser
 *     then carry a proper `Z` suffix, and the frontend can render them
 *     in the user's local timezone via `date-fns` / `Intl`.
 *   - `SET time_zone = '+00:00'` on every new physical connection forces
 *     the MySQL session into UTC, so `NOW()` / `CURRENT_TIMESTAMP` /
 *     `CURDATE()` and column defaults all line up with the explicit
 *     `UTC_TIMESTAMP()` calls used throughout the codebase.
 *
 * Net effect: storage and comparisons happen in UTC end-to-end; only
 * the UI converts to the viewer's local timezone for display.
 */
const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port: parseInt(process.env.DB_PORT || "3306"),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "deployment_monitor",
  timezone: "+00:00",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
});

pool.on("connection", (connection) => {
  connection.query("SET time_zone = '+00:00'");
});

export { pool };
