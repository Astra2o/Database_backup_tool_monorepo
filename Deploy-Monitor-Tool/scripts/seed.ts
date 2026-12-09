import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import "dotenv/config";

async function seed() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    port: parseInt(process.env.DB_PORT || "3306"),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "deployment_monitor",
  });

  const adminEmail = process.env.SEED_ADMIN_EMAIL;
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.error(
      "SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD environment variables are required."
    );
    await connection.end();
    process.exit(1);
  }

  const hashedPassword = await bcrypt.hash(adminPassword, 12);

  const [existing] = await connection.execute(
    "SELECT id FROM users WHERE email = ?",
    [adminEmail]
  );

  if ((existing as Array<unknown>).length > 0) {
    console.log("Admin user already exists, skipping seed.");
    await connection.end();
    return;
  }

  await connection.execute(
    "INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)",
    ["Admin", adminEmail, hashedPassword, "admin"]
  );

  console.log("Admin user created:");
  console.log(`  Email: ${adminEmail}`);
  console.log("  Password: (set from SEED_ADMIN_PASSWORD)");
  console.log("  (Change this password after first login!)");

  await connection.end();
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
