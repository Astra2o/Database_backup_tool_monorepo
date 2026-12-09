"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarFooter,
} from "@/components/ui/sidebar";
import {
  LayoutDashboard,
  Server,
  Bell,
  Users,
  Settings,
  Globe,
  FileUp,
  Monitor,
  Activity,
  Database,
  Bot,
  Radio,
  ClipboardList,
  Archive,
  FileBarChart,
} from "lucide-react";

const managerNav = [
  { title: "Dashboard", href: "/", icon: LayoutDashboard },
  { title: "Services", href: "/services", icon: Server },
  { title: "Site Monitoring", href: "/monitoring", icon: Activity },
  { title: "Import Data", href: "/services/import", icon: FileUp },
  { title: "GoDaddy Accounts", href: "/godaddy-accounts", icon: Globe },
  { title: "Notifications", href: "/notifications", icon: Bell },
];

// Servers and Agents are merged into a single "Server Agents" view —
// the old /backup/servers/* routes redirect there.
const backupNav = [
  { title: "Backup Dashboard", href: "/backup", icon: Database },
  { title: "Server Agents", href: "/backup/agents", icon: Bot },
  { title: "Collectors", href: "/backup/collectors", icon: Radio },
  { title: "Jobs", href: "/backup/jobs", icon: ClipboardList },
  { title: "Backups", href: "/backup/backups", icon: Archive },
  { title: "Reports", href: "/backup/reports", icon: FileBarChart },
];

const adminNav = [
  { title: "User Management", href: "/users", icon: Users },
  { title: "Settings", href: "/settings", icon: Settings },
];

export function AppSidebar() {
  const pathname = usePathname();
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";

  return (
    <Sidebar>
      <SidebarHeader className="border-b px-6 py-4">
        <Link href="/" className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <Monitor className="h-4 w-4" />
          </div>
          <span className="font-semibold text-lg">Deploy Monitor</span>
        </Link>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Navigation</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {managerNav.map((item) => (
                <SidebarMenuItem key={item.href}>
                  <SidebarMenuButton
                    render={<Link href={item.href} />}
                    isActive={pathname === item.href}
                  >
                    <item.icon className="h-4 w-4" />
                    <span>{item.title}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {isAdmin && (
          <SidebarGroup>
            <SidebarGroupLabel>Backups</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {backupNav.map((item) => (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton
                      render={<Link href={item.href} />}
                      isActive={pathname === item.href || (item.href !== "/backup" && pathname.startsWith(item.href))}
                    >
                      <item.icon className="h-4 w-4" />
                      <span>{item.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
        {isAdmin && (
          <SidebarGroup>
            <SidebarGroupLabel>Admin</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {adminNav.map((item) => (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton
                      render={<Link href={item.href} />}
                      isActive={pathname === item.href}
                    >
                      <item.icon className="h-4 w-4" />
                      <span>{item.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter className="border-t p-4">
        <div className="text-xs text-muted-foreground">
          Signed in as{" "}
          <span className="font-medium text-foreground">
            {session?.user?.name}
          </span>
          <br />
          <span className="capitalize">{session?.user?.role}</span>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
