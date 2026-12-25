import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { IconBrain as BrainIcon, IconInfoCircle as InfoIcon, IconMessage as MessageSquareIcon, IconRepeat as RepeatIcon, IconAdjustments as Settings2Icon, type TablerIcon as LucideIcon } from "@tabler/icons-react";
import type { Agent } from "@server/protocol.ts";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { AgentSettings } from "@/components/agent-settings";
import { MemoryView } from "@/components/memory-view";
import { RoutinesView } from "@/components/routines-view";
import { ProjectHeader } from "@/components/project-header";
import { MessageList } from "@/components/chat/message-list";
import { Composer } from "@/components/chat/composer";
import { generalProjectOf, getState, thisHostId, loadMessages, select, setUnreadMark, useStore, type AgentTab } from "@/lib/store";
import { RUNTIME_LABEL, isUnread, modelLabel } from "@/lib/format";
import { api } from "@/lib/api";

const AGENT_TABS: Array<{ value: AgentTab; icon: LucideIcon }> = [
  { value: "chat", icon: MessageSquareIcon },
  { value: "routines", icon: RepeatIcon },
  { value: "memory", icon: BrainIcon },
  { value: "settings", icon: Settings2Icon },
];

export function AgentView({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const selection = useStore((s) => s.selection);
  const server = useStore((s) => s.server);
  const accessName = useStore((s) => s.accessProfiles.find((p) => p.id === agent.accessProfileId)?.name ?? null);
  const hostLabel = useStore((s) => {
    const host = s.server?.hosts?.find((h) => h.id === agent.hostId);
    if (!host) return t("app.thisMac");
    const name = host.id === thisHostId(s) ? t("app.thisMac") : host.name;
    return host.online ? name : `${name} (${t("hosts.offline")})`;
  });
  const project = useStore((s) => s.projects.find((tp) => tp.id === s.selection.projectId) ?? generalProjectOf(s.projects, agent.id));
  const messages = useStore((s) => (project ? s.messages[project.id] : undefined));

  useEffect(() => {
    if (!project) return;
    void loadMessages(project.id);
    // Coming to a project: unread messages get the blue line, and the chat jumps there.
    setUnreadMark(project.id, isUnread(project) ? project.lastReadAt : null, true);
  }, [project?.id]);

  // Reading a project clears its "new" marker while the window is in front.
  const chatOpen = selection.tab === "chat";
  const readHold = useStore((s) => s.readHoldProjectId);
  useEffect(() => {
    if (!project || !chatOpen || project.lastAgentMessageAt <= project.lastReadAt) return;
    // Marked as unread: stays unread until the user leaves the project.
    if (readHold === project.id) return;
    const mark = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) void api.markRead(project.id).catch(() => undefined);
    };
    // Back from another app: what arrived meanwhile gets the blue line first.
    const onFocus = () => {
      const current = getState().projects.find((tp) => tp.id === project.id);
      if (current && isUnread(current)) setUnreadMark(current.id, current.lastReadAt);
      mark();
    };
    const timer = setTimeout(mark, 600);
    window.addEventListener("focus", onFocus);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [project?.id, project?.lastAgentMessageAt, project?.lastReadAt, chatOpen, readHold]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4 max-md:h-12 max-md:gap-2 max-md:px-2" data-drag>
        <SidebarTrigger className="-ml-1" />
        <h1 className="shrink-0 text-base font-medium max-md:min-w-0 max-md:shrink max-md:truncate">{agent.name}</h1>
        {/* Phone: the details of the badge below live behind an info button. */}
        <Popover>
          <PopoverTrigger
            className="-ml-1 hidden shrink-0 rounded-full p-1.5 text-muted-foreground hover:text-foreground max-md:block"
            aria-label={t("chat.details")}
          >
            <InfoIcon className="size-4" />
          </PopoverTrigger>
          <PopoverContent>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              {[
                [t("agent.runtime"), RUNTIME_LABEL[agent.runtime]],
                [t("agent.model"), modelLabel(agent, server, t)],
                [t("agent.access"), accessName ?? t(agent.runtime === "gemini" ? "agent.cliLogin" : "agent.subscription")],
                [t("accessProfiles.host"), hostLabel],
              ].map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="font-medium wrap-break-word">{value}</dd>
                </div>
              ))}
            </dl>
          </PopoverContent>
        </Popover>
        {/* In a narrow window the details shorten, never the agent's name. */}
        <Badge variant="secondary" className="min-w-0 shrink justify-start font-normal max-md:hidden">
          <span className="truncate">
            {RUNTIME_LABEL[agent.runtime]} · {modelLabel(agent, server, t)} · {accessName ?? t(agent.runtime === "gemini" ? "agent.cliLogin" : "agent.subscription")} · {hostLabel}
          </span>
        </Badge>
        <Tabs className="ml-auto shrink-0" value={selection.tab} onValueChange={(tab) => select({ tab: tab as AgentTab })}>
          {/* Phone: icons only, so the bar stays one line and the chat keeps its height. */}
          <TabsList>
            {AGENT_TABS.map(({ value, icon: Icon }) => (
              <TabsTrigger key={value} value={value} aria-label={t(`tabs.${value}`)} title={t(`tabs.${value}`)} className="max-md:px-2.5">
                <Icon className="hidden size-4 max-md:block" aria-hidden />
                <span className="max-md:hidden">{t(`tabs.${value}`)}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </header>
      {selection.tab === "chat" && project && (
        <>
          <ProjectHeader key={`header:${project.id}`} project={project} agent={agent} />
          {messages ? (
            <MessageList messages={messages} project={project} owner={agent} />
          ) : (
            <div className="flex-1" />
          )}
          <Composer key={`composer:${project.id}`} project={project} agent={agent} />
        </>
      )}
      {selection.tab === "settings" && <AgentSettings agent={agent} />}
      {selection.tab === "routines" && <RoutinesView agent={agent} />}
      {selection.tab === "memory" && <MemoryView agent={agent} />}
    </div>
  );
}
