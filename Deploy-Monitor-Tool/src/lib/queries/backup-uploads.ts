import { pool } from "@/lib/db";
import { BackupUploadRow } from "@/lib/types";
import { ResultSetHeader } from "mysql2";

export async function createUpload(data: {
  upload_id: string;
  job_id: number;
  total_chunks: number;
  expected_size_bytes: number | null;
  temp_path: string;
}) {
  const [result] = await pool.execute<ResultSetHeader>(
    `INSERT INTO backup_uploads (upload_id, job_id, total_chunks, expected_size_bytes, temp_path)
     VALUES (?, ?, ?, ?, ?)`,
    [
      data.upload_id,
      data.job_id,
      data.total_chunks,
      data.expected_size_bytes,
      data.temp_path,
    ]
  );
  return result.insertId;
}

export async function getUploadById(uploadId: string) {
  const [rows] = await pool.execute<BackupUploadRow[]>(
    "SELECT * FROM backup_uploads WHERE upload_id = ? LIMIT 1",
    [uploadId]
  );
  return rows[0] || null;
}

export async function incrementReceivedChunks(uploadId: string) {
  await pool.execute(
    "UPDATE backup_uploads SET received_chunks = received_chunks + 1, status = 'uploading' WHERE upload_id = ?",
    [uploadId]
  );
}

export async function updateUploadStatus(uploadId: string, status: string) {
  await pool.execute(
    "UPDATE backup_uploads SET status = ? WHERE upload_id = ?",
    [status, uploadId]
  );
}

export async function getStaleUploads(olderThanHours: number) {
  const [rows] = await pool.execute<BackupUploadRow[]>(
    `SELECT * FROM backup_uploads
     WHERE status IN ('initialized','uploading')
       AND created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? HOUR)`,
    [olderThanHours]
  );
  return rows;
}
