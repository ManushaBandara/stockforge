import {
  Mango,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Code2,
} from "lucide-react";
import Navigation from "./navigation";

import { useEffect, useState } from "react";
import packageJson from "../../../package.json";

interface SidebarProps {
  activePage: string;
  onNavigate: (page: string) => void;
  collapsed: boolean;
  setCollapsed: (value: boolean) => void;
}

interface Contributor {
  id: number;
  login: string;
  avatar_url: string;
  html_url: string;
}

function DeveloperCard() {
  const [contributors, setContributors] = useState<Contributor[]>([]);

  useEffect(() => {
    fetch("https://api.github.com/repos/ukihunter/stockforge/contributors")
      .then((res) => {
        if (!res.ok) throw new Error("Failed to fetch contributors");
        return res.json();
      })
      .then((data: Contributor[]) => {
        setContributors(data.slice(0, 5));
      })
      .catch((error) => console.error("GitHub contributors:", error));
  }, []);

  return (
    <div className="rounded-xl border border-sidebar-border bg-white/[0.03] p-3">
      {/* Header */}
      {/* <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-lg bg-violet-500/15 sf-accent-soft">
            <Code2 size={15} />
          </div>

          <span className="text-xs font-semibold">Development Team</span>
        </div>

        <span className="rounded-md bg-violet-500/15 px-2 py-1 text-[10px] sf-accent-soft">
          v{packageJson.version}
        </span>
      </div> */}

      {/* Developer Details */}
      <div className="mb-3">
        <p className="text-[11px] text-muted-foreground">
          Crafted and maintained by
        </p>

        <p className="mt-1 text-xs font-medium text-white">
          StockForge Developers
        </p>
      </div>

      {/* GitHub Contributors */}
      <div className="flex items-center justify-between">
        <div className="flex -space-x-2">
          {contributors.map((contributor) => (
            <a
              key={contributor.id}
              href={contributor.html_url}
              target="_blank"
              rel="noopener noreferrer"
              title={contributor.login}
              className="relative rounded-full ring-2 ring-[#171717] transition-transform hover:z-10 hover:-translate-y-1"
            >
              <img
                src={contributor.avatar_url}
                alt={contributor.login}
                className="size-7 rounded-full object-cover"
              />
            </a>
          ))}

          {contributors.length === 0 && (
            <span className="text-[10px] text-muted-foreground">
              Loading contributors...
            </span>
          )}
        </div>

        <a
          href="https://github.com/ukihunter/stockforge"
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1.5 text-[10px] text-muted-foreground transition-colors hover:text-white"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M12 .5a12 12 0 0 0-3.79 23.39c.6.11.82-.26.82-.58v-2.23c-3.34.73-4.04-1.42-4.04-1.42-.55-1.39-1.33-1.76-1.33-1.76-1.09-.75.08-.74.08-.74 1.2.08 1.84 1.23 1.84 1.23 1.07 1.83 2.81 1.3 3.5.99.11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.34-5.47-5.95 0-1.31.47-2.38 1.23-3.22-.12-.3-.53-1.52.12-3.17 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.29-1.23 3.29-1.23.66 1.65.25 2.87.13 3.17.77.84 1.23 1.91 1.23 3.22 0 4.62-2.8 5.64-5.48 5.94.43.37.81 1.1.81 2.22v3.29c0 .32.22.69.83.57A12 12 0 0 0 12 .5Z" />
          </svg>
          GitHub
        </a>
      </div>

      {/* Footer */}
      {/* <div className="mt-3 border-t border-white/10 pt-2">
        <p className="text-[10px] text-muted-foreground">
          © {new Date().getFullYear()} StockForge. All rights reserved.
        </p>
      </div> */}
    </div>
  );
}

export default function Sidebar({
  activePage,
  onNavigate,
  collapsed,
  setCollapsed,
}: SidebarProps) {
  return (
    <aside
      className={`fixed inset-y-0 left-0 z-20 flex flex-col border-r border-sidebar-border bg-black transition-all duration-300 ease-in-out ${
        collapsed ? "w-[72px]" : "w-[248px]"
      }`}
    >
      {/* Header */}
      <div
        className={`flex h-[68px] shrink-0 items-center border-b border-sidebar-border ${
          collapsed ? "justify-center px-2" : "gap-3 px-6"
        }`}
      >
        <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-red-700 text-white shadow-lg shadow-violet-500/20">
          <Mango size={19} strokeWidth={3} />
        </div>

        {!collapsed && (
          <div className="min-w-0">
            <p className="text-[15px] font-semibold tracking-tight">
              StockForge
            </p>
            <p className="text-[11px] text-muted-foreground">
              Creative workspace
            </p>
          </div>
        )}
      </div>

      {/* Navigation */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden">
        <Navigation
          activePage={activePage}
          onNavigate={onNavigate}
          collapsed={collapsed}
        />
      </div>

      {/* Bottom Section */}
      <div className="mt-auto shrink-0 p-3">
        {!collapsed && <DeveloperCard />}

        {/* Collapse Toggle */}
        <button
          onClick={() => setCollapsed(!collapsed)}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className={`mt-3 flex w-full items-center rounded-lg py-2 text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground ${
            collapsed ? "justify-center" : "justify-start px-2"
          }`}
        >
          {collapsed ? (
            <PanelLeftOpen size={18} />
          ) : (
            <>
              <PanelLeftClose size={18} />
              <span className="ml-3 text-xs">Collapse sidebar</span>
            </>
          )}
        </button>

        {/* Workspace Account */}
        <button
          title={collapsed ? "My Workspace" : undefined}
          className={`mt-2 flex w-full items-center rounded-lg py-2 text-left transition-colors hover:bg-sidebar-accent ${
            collapsed ? "justify-center" : "gap-3 px-2"
          }`}
        >
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-red-400 to-white-600 text-xs font-semibold text-white">
            SF
          </div>

          {!collapsed && (
            <>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium">My Workspace</p>
                <p className="text-[10px] text-muted-foreground">
                  Local account
                </p>
              </div>

              <MoreHorizontal size={16} className="text-muted-foreground" />
            </>
          )}
        </button>
      </div>
    </aside>
  );
}
