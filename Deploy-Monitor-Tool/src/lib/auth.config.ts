import type { NextAuthConfig } from "next-auth";

export const authConfig = {
  // Required when running behind reverse proxies / custom hosts in production.
  trustHost: true,
  pages: {
    signIn: "/login",
  },
  callbacks: {
    async authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user;
      const pathname = nextUrl.pathname;
      const isOnLogin = pathname === "/login";

      if (isOnLogin) {
        return isLoggedIn ? Response.redirect(new URL("/", nextUrl)) : true;
      }

      if (!isLoggedIn) return false;

      const role = auth?.user?.role;
      const adminOnlyPaths = ["/users", "/settings", "/backup"];
      if (adminOnlyPaths.some((p) => pathname.startsWith(p)) && role !== "admin") {
        return Response.redirect(new URL("/", nextUrl));
      }

      return true;
    },
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.role = (user as { role: string }).role;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.role = token.role as string;
      }
      return session;
    },
  },
  providers: [],
  session: {
    strategy: "jwt",
  },
} satisfies NextAuthConfig;
