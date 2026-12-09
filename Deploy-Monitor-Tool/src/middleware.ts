import NextAuth from "next-auth";
import { authConfig } from "@/lib/auth.config";

export default NextAuth(authConfig).auth;

export const config = {
  matcher: [
    "/((?!api/auth|api/cron|api/agent|api/collector|api/backups|downloads|_next/static|_next/image|favicon.ico).*)",
  ],
};
